import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const cors = {
  'Access-Control-Allow-Origin': Deno.env.get('PAYSTACK_ALLOWED_ORIGIN') || 'http://localhost:4321',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...cors, 'Content-Type': 'application/json' } });
const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const secret = Deno.env.get('PAYSTACK_SECRET_KEY');

const verifyAndReserve = async (reference: string): Promise<{ error?: string; status?: number; reservation?: any; displayReference?: string }> => {
  // Accept legacy references for pending checkouts; new checkouts use YMR-BUS.
  if (!/^YMR-(?:BUS-)?[0-9a-f-]{36}$/i.test(reference)) return { error: 'Invalid payment reference.', status: 400 };
  // The Paystack reference remains the UUID used to verify the transaction.
  // For bulk bookings, show the shorter human-readable booking code to users.
  let displayReference = reference;
  const { data: batch, error: batchLookupError } = await supabase
    .from('ymr_bus_reservation_batches')
    .select('group_ticket_id')
    .eq('reference', reference)
    .maybeSingle();
  if (batchLookupError) {
    console.error('Bulk booking reference lookup failed', { reference, code: batchLookupError.code, message: batchLookupError.message });
  } else if (batch?.group_ticket_id) {
    displayReference = batch.group_ticket_id;
  }
  const verification = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, { headers: { Authorization: `Bearer ${secret}` } });
  const result = await verification.json();
  if (!verification.ok || !result.status || result.data?.status !== 'success') {
    if (['failed', 'abandoned', 'reversed'].includes(result.data?.status)) await supabase.rpc('release_ymr_bus_hold', { p_reference: reference });
    return { error: 'Payment has not been confirmed. If you were charged, contact YMR support with your booking reference.', status: 402, displayReference };
  }
  const paidAmountKobo = Number(result.data.amount);
  const requestedAmountKobo = Number(result.data.requested_amount);
  const feesKobo = Number(result.data.fees ?? 0);
  const hasRequestedAmount = Number.isSafeInteger(requestedAmountKobo) && requestedAmountKobo > 0;
  const fareAmountKobo = hasRequestedAmount ? requestedAmountKobo : paidAmountKobo;
  // Paystack can add its processing fee to the customer's total when the
  // merchant has fee pass-through enabled. Accept that only when the verify
  // response proves the original requested fare and the net amount match.
  const amountMatchesFare = paidAmountKobo === fareAmountKobo
    || (Number.isSafeInteger(feesKobo) && feesKobo >= 0 && paidAmountKobo - feesKobo === fareAmountKobo);
  if (!Number.isSafeInteger(paidAmountKobo) || paidAmountKobo <= 0 || !amountMatchesFare) {
    console.error('Paystack amount does not reconcile to requested fare', {
      reference,
      paidAmountKobo,
      requestedAmountKobo: hasRequestedAmount ? requestedAmountKobo : null,
      feesKobo,
      currency: String(result.data.currency || ''),
    });
    return { error: 'The Paystack charge does not reconcile to the seat fare. Keep your booking reference and contact YMR support.', status: 409, displayReference };
  }
  const { data: reservation, error } = await supabase.rpc('confirm_ymr_bus_payment', {
    p_reference: reference, p_amount_kobo: fareAmountKobo, p_currency: String(result.data.currency || ''),
  });
  if (error) {
    // Keep the reference and database diagnostic in function logs, never expose
    // passenger details or raw database errors to the browser.
    console.error('Reservation confirmation RPC failed', {
      reference,
      code: error.code,
      message: error.message,
      details: error.details,
      hint: error.hint,
      paidAmountKobo,
      requestedAmountKobo: hasRequestedAmount ? requestedAmountKobo : null,
      feesKobo,
      currency: String(result.data.currency || ''),
    });
    return { error: 'Payment was received, but the seat confirmation needs another check. Keep your booking reference and use Check payment again.', status: 503, displayReference };
  }
  if (!reservation?.ok) {
    console.error('Reservation confirmation rejected', {
      reference,
      reason: reservation?.reason || 'unknown',
      paidAmountKobo,
      requestedAmountKobo: hasRequestedAmount ? requestedAmountKobo : null,
      feesKobo,
      currency: String(result.data.currency || ''),
    });
    const message = reservation?.reason === 'amount_mismatch' ? 'The amount verified by Paystack does not match this route fare. Contact YMR support with your payment reference.'
      : reservation?.reason === 'currency_mismatch' ? 'The payment currency could not be verified. Contact YMR support with your payment reference.'
        : reservation?.reason === 'hold_missing' ? 'The seat hold expired and was released before payment confirmation. Contact YMR support with your payment reference.'
          : reservation?.reason === 'seat_taken' ? 'This seat was taken before payment confirmation. Your payment reference has been saved for YMR support.'
            : reservation?.reason === 'email_taken' || reservation?.reason === 'phone_taken' ? 'A reservation already exists for these contact details. Your payment reference has been saved for YMR support.'
              : 'This seat or contact detail conflicts with another confirmed reservation. Your payment reference has been saved for YMR support.';
    return { error: message, status: 409, displayReference };
  }
  return { reservation };
};

Deno.serve(async (request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: cors });
  if (request.method !== 'POST') return json({ error: 'Method not allowed.' }, 405);
  if (!secret) return json({ error: 'Payments are not configured yet.' }, 503);

  try {
    const rawBody = await request.text();
    const body = JSON.parse(rawBody);
    if (body.event === 'charge.success') {
      const signature = request.headers.get('x-paystack-signature') || '';
      const hmacKey = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-512' }, false, ['sign']);
      const digest = new Uint8Array(await crypto.subtle.sign('HMAC', hmacKey, new TextEncoder().encode(rawBody)));
      const expected = Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
      if (!signature || signature.length !== expected.length) return json({ error: 'Invalid webhook signature.' }, 401);
      let mismatch = 0;
      for (let i = 0; i < expected.length; i += 1) mismatch |= expected.charCodeAt(i) ^ signature.toLowerCase().charCodeAt(i);
      if (mismatch !== 0) return json({ error: 'Invalid webhook signature.' }, 401);
      const outcome = await verifyAndReserve(String(body.data?.reference || ''));
      if (outcome.error) return json({ error: outcome.error }, outcome.status);
      return json({ received: true });
    }
    if (body.event) return json({ received: true });
    if (body.action === 'release') {
      const reference = String(body.reference || '');
      if (!/^YMR-(?:BUS-)?[0-9a-f-]{36}$/i.test(reference)) return json({ error: 'Invalid payment reference.' }, 400);
      const verification = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(reference)}`, { headers: { Authorization: `Bearer ${secret}` } });
      const result = await verification.json();
      if (verification.ok && result.status && result.data?.status === 'success') {
        const outcome = await verifyAndReserve(reference);
        if (outcome.error) return json({ error: outcome.error }, outcome.status);
        return json({ released: false, reservation: outcome.reservation });
      }
      if (!verification.ok) return json({ error: 'Paystack could not confirm whether this checkout is finished. Keep the seat for now and try again shortly.' }, 502);
      if (!['failed', 'abandoned', 'reversed'].includes(result.data?.status)) {
        return json({ error: 'This Paystack checkout is still in progress. Complete it or wait until Paystack marks it abandoned before changing seats.' }, 409);
      }
      const { error } = await supabase.rpc('release_ymr_bus_hold', { p_reference: reference });
      if (error) throw error;
      return json({ released: true });
    }
    if (body.action === 'cancel_pending') {
      const email = String(body.email || '').trim().toLowerCase();
      const phone = String(body.phone_number || '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !phone) return json({ error: 'Enter the same email and phone used at checkout.' }, 400);
      const { data: candidateHolds, error: lookupError } = await supabase.from('ymr_bus_seat_holds').select('reference,phone_number,authorization_url').eq('email', email);
      if (lookupError) throw lookupError;
      const normalizedPhone = phone.replace(/\D/g, '');
      const holds = (candidateHolds || []).filter((hold) => String(hold.phone_number || '').replace(/\D/g, '') === normalizedPhone);
      const { data: candidateBatches, error: batchLookupError } = await supabase.from('ymr_bus_reservation_batches').select('reference,coordinator_phone,authorization_url').eq('coordinator_email', email).eq('status', 'pending');
      if (batchLookupError) throw batchLookupError;
      const batches = (candidateBatches || []).filter((batch) => String(batch.coordinator_phone || '').replace(/\D/g, '') === normalizedPhone);
      const pending = [...holds, ...batches];
      let checkoutStillActive = false;
      for (const hold of pending) {
        const verification = await fetch(`https://api.paystack.co/transaction/verify/${encodeURIComponent(hold.reference)}`, { headers: { Authorization: `Bearer ${secret}` } });
        const result = await verification.json();
        if (verification.ok && result.status && result.data?.status === 'success') {
          const outcome = await verifyAndReserve(hold.reference);
          if (outcome.error) return json({ error: outcome.error }, outcome.status);
          return json({ reservation: outcome.reservation, released: false });
        }
        if (!verification.ok) return json({ error: 'Paystack could not confirm whether this checkout is finished. Keep the seat for now and try again shortly.' }, 502);
        if (['failed', 'abandoned', 'reversed'].includes(result.data?.status)) {
          const { error } = await supabase.rpc('release_ymr_bus_hold', { p_reference: hold.reference });
          if (error) throw error;
        } else {
          checkoutStillActive = true;
          if (hold.authorization_url) return json({ pending: true, reference: hold.reference, authorization_url: hold.authorization_url });
        }
      }
      if (checkoutStillActive) return json({ pending: true, message: 'Paystack still has a checkout open, but this older checkout has no saved resume link. Reopen its original Paystack tab or contact YMR support with your coordinator phone and email. Seats remain held while payment is checked.' });
      return json({ released: true });
    }
    if (body.action === 'initialize') {
      const { bus_id, seat_number, full_name, phone_number, email } = body;
      const normalizedPhone = String(phone_number || '').replace(/\D/g, '');
      if (![bus_id, seat_number, full_name, phone_number, email].every(Boolean) || String(bus_id).length > 100 || !Number.isInteger(Number(seat_number)) || Number(seat_number) < 1 || Number(seat_number) > 55 || String(full_name).trim().length > 120 || String(phone_number).trim().length > 40 || normalizedPhone.length < 7 || normalizedPhone.length > 15 || String(email).trim().length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) return json({ error: 'Enter a valid name, phone number, email, and seat.' }, 400);
      const callbackOrigin = Deno.env.get('PAYSTACK_CALLBACK_ORIGIN') || request.headers.get('origin');
      let callbackBase: URL;
      try { callbackBase = new URL(callbackOrigin || ''); } catch { return json({ error: 'Payment callback URL is not configured.' }, 503); }
      if (callbackBase.protocol !== 'https:' && callbackBase.hostname !== 'localhost' && callbackBase.hostname !== '127.0.0.1') return json({ error: 'Payment callback URL must use HTTPS.' }, 503);
      const reference = `YMR-BUS-${crypto.randomUUID()}`;
      const { data: hold, error: holdError } = await supabase.rpc('hold_ymr_bus_seat', {
        p_bus_id: bus_id, p_seat_number: Number(seat_number), p_full_name: String(full_name).trim(),
        p_phone_number: String(phone_number).trim(), p_email: String(email).trim().toLowerCase(), p_reference: reference,
      });
      if (holdError) throw holdError;
      if (!hold?.ok) {
        const message = hold?.reason === 'duplicate'
          ? 'Sorry, you already have a seat reserved.'
          : hold?.reason === 'pending'
            ? 'A checkout is already in progress for this email or phone. Complete it or check its status before starting another.'
            : 'That seat is no longer available. Choose another seat.';
        return json({ error: message }, 409);
      }

      const initialized = await fetch('https://api.paystack.co/transaction/initialize', {
        method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: hold.email, amount: hold.amount_kobo, currency: 'NGN', reference, bearer: 'account',
          callback_url: new URL('/bus-reservation?payment=return', callbackBase).toString(),
          metadata: { custom_fields: [
            { display_name: 'Payment category', variable_name: 'payment_category', value: 'Bus Seat Reservation' },
            { display_name: 'YMR bus seat', variable_name: 'ticket_id', value: hold.ticket_id },
          ] } }),
      });
      const result = await initialized.json();
      if (!initialized.ok || !result.status || !result.data?.authorization_url) {
        await supabase.rpc('release_ymr_bus_hold', { p_reference: reference });
        return json({ error: 'Could not start checkout. Please try again.' }, 502);
      }
      const { error: saveCheckoutError } = await supabase.from('ymr_bus_seat_holds').update({ authorization_url: result.data.authorization_url }).eq('reference', reference);
      if (saveCheckoutError) console.error('Could not save individual checkout resume URL', { reference, code: saveCheckoutError.code, message: saveCheckoutError.message });
      return json({ authorization_url: result.data.authorization_url, reference });
    }

    if (body.action === 'initialize_bulk') {
      const enabled = Deno.env.get('YMR_BULK_RESERVATIONS_ENABLED') === 'true';
      const accessCode = Deno.env.get('YMR_BULK_RESERVATION_ACCESS_CODE') || '';
      const closeAt = Deno.env.get('YMR_BULK_RESERVATIONS_CLOSE_AT') || '';
      const closeTime = closeAt ? Date.parse(closeAt) : Number.NaN;
      if (!enabled || !accessCode || !closeAt || !Number.isFinite(closeTime) || Date.now() >= closeTime) {
        return json({ error: 'Coordinator bulk booking is currently closed. Please contact the YMR transport team.' }, 403);
      }
      const { bus_id, seat_numbers, phone_number, email, access_code } = body;
      const normalizedPhone = String(phone_number || '').replace(/\D/g, '');
      if (String(access_code || '') !== accessCode) return json({ error: 'The coordinator access code is incorrect.' }, 403);
      if (!bus_id || String(bus_id).length > 100 || !Array.isArray(seat_numbers) || seat_numbers.length < 1 || seat_numbers.length > 55
          || seat_numbers.some((seat) => !Number.isInteger(seat) || seat < 1 || seat > 55)
          || new Set(seat_numbers).size !== seat_numbers.length
          || String(phone_number || '').trim().length > 40 || normalizedPhone.length < 7 || normalizedPhone.length > 15
          || String(email || '').trim().length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())) {
        return json({ error: 'Enter a valid coordinator phone and email, and select one or more seats.' }, 400);
      }
      const callbackOrigin = Deno.env.get('PAYSTACK_CALLBACK_ORIGIN') || request.headers.get('origin');
      let callbackBase: URL;
      try { callbackBase = new URL(callbackOrigin || ''); } catch { return json({ error: 'Payment callback URL is not configured.' }, 503); }
      if (callbackBase.protocol !== 'https:' && callbackBase.hostname !== 'localhost' && callbackBase.hostname !== '127.0.0.1') return json({ error: 'Payment callback URL must use HTTPS.' }, 503);
      const reference = `YMR-BUS-${crypto.randomUUID()}`;
      const { data: hold, error: holdError } = await supabase.rpc('hold_ymr_bus_seats_bulk', {
        p_bus_id: bus_id,
        p_seat_numbers: seat_numbers,
        p_phone_number: String(phone_number).trim(),
        p_email: String(email).trim().toLowerCase(),
        p_reference: reference,
      });
      if (holdError) throw holdError;
      if (!hold?.ok) {
        const message = hold?.reason === 'duplicate' ? 'This coordinator contact already has an individual seat reservation.'
          : hold?.reason === 'pending' ? 'A checkout is already in progress for this coordinator contact.'
            : hold?.reason === 'invalid_seats' ? 'Choose distinct available seats on this bus.'
              : 'One or more selected seats are no longer available. Refresh the seats and try again.';
        return json({ error: message }, 409);
      }
      const initialized = await fetch('https://api.paystack.co/transaction/initialize', {
        method: 'POST', headers: { Authorization: `Bearer ${secret}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ email: hold.email, amount: hold.amount_kobo, currency: 'NGN', reference, bearer: 'account',
          callback_url: new URL('/bus-reservation?payment=return', callbackBase).toString(),
          metadata: { custom_fields: [
            { display_name: 'Payment category', variable_name: 'payment_category', value: 'YMR Bus Bulk Reservation' },
            { display_name: 'Seats reserved', variable_name: 'seat_numbers', value: seat_numbers.slice().sort((a, b) => a - b).join(', ') },
            { display_name: 'Route', variable_name: 'route_name', value: hold.route_name },
            { display_name: 'Bus', variable_name: 'bus_name', value: `${hold.route_name} Bus ${hold.bus_number}` },
            { display_name: 'Booking reference', variable_name: 'booking_reference', value: hold.booking_reference },
          ] } }),
      });
      const result = await initialized.json();
      if (!initialized.ok || !result.status || !result.data?.authorization_url) {
        await supabase.rpc('release_ymr_bus_hold', { p_reference: reference });
        return json({ error: 'Could not start payment. Please try again.' }, 502);
      }
      const { error: saveCheckoutError } = await supabase.from('ymr_bus_reservation_batches').update({ authorization_url: result.data.authorization_url }).eq('reference', reference);
      if (saveCheckoutError) console.error('Could not save bulk checkout resume URL', { reference, code: saveCheckoutError.code, message: saveCheckoutError.message });
      return json({ authorization_url: result.data.authorization_url, reference });
    }

    if (body.action === 'verify') {
      const reference = String(body.reference || '');
      const outcome = await verifyAndReserve(reference);
      return outcome.error
        ? json({ error: outcome.error, display_reference: outcome.displayReference }, outcome.status)
        : json({ reservation: outcome.reservation });
    }
    return json({ error: 'Unknown payment action.' }, 400);
  } catch (error) {
    console.error('Bus payment error', error);
    return json({ error: 'The payment service could not complete this request.' }, 500);
  }
});
