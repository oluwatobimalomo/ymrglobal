import { createClient } from 'https://esm.sh/@supabase/supabase-js@2';

const allowedOrigins = new Set((Deno.env.get('PAYSTACK_ALLOWED_ORIGIN') || 'http://localhost:4321').split(',').map((origin) => origin.trim()).filter(Boolean));
const corsHeaders = (origin = '') => ({
  'Access-Control-Allow-Origin': allowedOrigins.has(origin) ? origin : [...allowedOrigins][0] || 'null',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
  'Vary': 'Origin',
});
const supabase = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!);
const secret = Deno.env.get('PAYSTACK_SECRET_KEY');
const recoveryPepper = Deno.env.get('YMR_TICKET_RECOVERY_SECRET');
const resendApiKey = Deno.env.get('RESEND_API_KEY');
const recoveryFrom = Deno.env.get('YMR_TICKET_RECOVERY_FROM');
const normalizePhone = (value: unknown) => String(value || '').replace(/\D/g, '');
const normalizeEmail = (value: unknown) => String(value || '').trim().toLowerCase();
const hashRecoveryCode = async (id: string, code: string, email: string, phone: string) => {
  if (!recoveryPepper) throw new Error('Ticket recovery is not configured.');
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(recoveryPepper), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const digest = new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}:${code}:${email}:${phone}`)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, '0')).join('');
};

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
  const requestOrigin = request.headers.get('origin') || '';
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { ...corsHeaders(requestOrigin), 'Content-Type': 'application/json' } });
  if (request.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders(requestOrigin) });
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
    if (body.action === 'admin_bus_fleet') {
      const adminCode = Deno.env.get('YMR_BUS_SUPERADMIN_CODE') || '';
      if (!adminCode || String(body.admin_code || '') !== adminCode) return json({ error: 'Super-admin access code is incorrect.' }, 403);
      const { data, error } = await supabase.from('ymr_bus_fleet').select('id,bus_number,route_order,ymr_bus_routes(route_name,route_code)').order('route_order').order('bus_number');
      if (error) throw error;
      return json({ buses: data || [] });
    }
    if (body.action === 'admin_bus_reservations') {
      const adminCode = Deno.env.get('YMR_BUS_SUPERADMIN_CODE') || '';
      if (!adminCode || String(body.admin_code || '') !== adminCode) return json({ error: 'Super-admin access code is incorrect.' }, 403);
      const busId = String(body.bus_id || '');
      if (!busId || busId.length > 100) return json({ error: 'Choose a bus.' }, 400);
      const { data, error } = await supabase.from('bus_seat_reservations').select('id,bus_id,route_name,bus_number,seat_number,ticket_id,full_name,phone_number,email,payment_reference,reservation_group_reference').eq('bus_id', busId).order('seat_number');
      if (error) throw error;
      return json({ reservations: data || [] });
    }
    if (body.action === 'admin_reassign_bus_seats') {
      const adminCode = Deno.env.get('YMR_BUS_SUPERADMIN_CODE') || '';
      if (!adminCode || String(body.admin_code || '') !== adminCode) return json({ error: 'Super-admin access code is incorrect.' }, 403);
      const ids = body.reservation_ids;
      const destinationBusId = String(body.destination_bus_id || '');
      if (!Array.isArray(ids) || !ids.length || ids.length > 55 || ids.some((id) => typeof id !== 'string') || !destinationBusId) return json({ error: 'Choose passengers and a destination bus.' }, 400);
      const { data, error } = await supabase.rpc('move_ymr_bus_reservations', { p_reservation_ids: ids, p_destination_bus_id: destinationBusId });
      if (error) throw error;
      if (!data?.ok) {
        const message = data?.reason === 'not_enough_seats' ? 'There are not enough available seats on the destination bus for everyone selected.'
          : data?.reason === 'seat_conflict' || data?.reason === 'seat_held' ? 'The destination seats changed while this move was processing. Refresh the buses and try again.'
          : data?.reason === 'route_mismatch' ? 'Passengers can only be moved to another bus on the same route.'
            : data?.reason === 'reservation_not_found' ? 'Some selected reservations no longer exist. Reload the bus manifest.'
              : 'That move could not be completed. Reload and try again.';
        return json({ error: message }, 409);
      }
      return json({ moved: data.moved });
    }
    if (body.action === 'admin_reassign_empty_bus') {
      const adminCode = Deno.env.get('YMR_BUS_SUPERADMIN_CODE') || '';
      if (!adminCode || String(body.admin_code || '') !== adminCode) return json({ error: 'Super-admin access code is incorrect.' }, 403);
      const busId = String(body.bus_id || '');
      const routeOrder = Number(body.destination_route_order);
      if (!busId || !Number.isInteger(routeOrder) || routeOrder < 1 || routeOrder > 99) return json({ error: 'Choose a bus and destination route.' }, 400);
      const { data, error } = await supabase.rpc('reassign_empty_ymr_bus', { p_bus_id: busId, p_destination_route_order: routeOrder });
      if (error) throw error;
      if (!data?.ok) {
        const message = data?.reason === 'bus_not_empty' ? 'This bus still has confirmed reservations or active checkouts. Move or resolve those first.'
          : data?.reason === 'source_not_last' ? 'Only the last numbered bus on a route can be reallocated, so the route numbering stays consecutive.'
            : data?.reason === 'last_route_bus' ? 'A route must keep at least one bus.'
            : data?.reason === 'same_route' ? 'Choose a different destination route.'
              : data?.reason === 'destination_conflict' ? 'The destination bus number is already in use. Refresh the fleet and try again.'
                : 'That bus could not be reallocated. Refresh the fleet and try again.';
        return json({ error: message }, 409);
      }
      return json({ bus: data });
    }
    if (body.action === 'ticket_recovery_send') {
      const purpose = body.purpose === 'manifest' ? 'manifest' : 'ticket';
      const email = normalizeEmail(body.email);
      const phone = normalizePhone(body.phone_number);
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || phone.length < 7 || phone.length > 15) {
        return json({ error: 'Enter the email address and phone number used for the reservation.' }, 400);
      }
      if (!recoveryPepper || !resendApiKey || !recoveryFrom) return json({ error: 'Ticket recovery email is not configured yet. Please contact YMR support.' }, 503);
      const genericResponse = { ok: true, message: 'If a confirmed reservation matches those details, a verification code will be sent to the booking email.' };
      const { error: cleanupError } = await supabase.from('ymr_bus_ticket_recovery_codes').delete().lt('expires_at', new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString());
      if (cleanupError) throw cleanupError;
      const since = new Date(Date.now() - 10 * 60 * 1000).toISOString();
      const { count: recentRequests, error: rateLimitError } = await supabase.from('ymr_bus_ticket_recovery_codes')
        .select('id', { count: 'exact', head: true }).eq('purpose', purpose).eq('email', email).gte('created_at', since);
      if (rateLimitError) throw rateLimitError;
      if ((recentRequests || 0) >= 3) return json(genericResponse);
      let hasReservation = false;
      if (purpose === 'manifest') {
        const { data, error } = await supabase.from('ymr_bus_reservation_batches').select('reference,coordinator_phone').eq('status','success').eq('coordinator_email',email).limit(100);
        if (error) throw error;
        hasReservation = (data || []).some((batch) => normalizePhone(batch.coordinator_phone) === phone);
      } else {
        const { data: emailMatches, error: reservationLookupError } = await supabase.from('bus_seat_reservations').select('id,phone_number').eq('email', email).limit(100);
        if (reservationLookupError) throw reservationLookupError;
        hasReservation = (emailMatches || []).some((reservation) => normalizePhone(reservation.phone_number) === phone);
      }
      if (!hasReservation) return json(genericResponse);

      const code = String(crypto.getRandomValues(new Uint32Array(1))[0] % 1_000_000).padStart(6, '0');
      const id = crypto.randomUUID();
      const codeHash = await hashRecoveryCode(id, code, email, phone);
      const { error: insertError } = await supabase.from('ymr_bus_ticket_recovery_codes').insert({
        id, email, phone_number: phone, purpose, code_hash: codeHash,
        expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
      });
      if (insertError) throw insertError;
      const mail = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${resendApiKey}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: recoveryFrom,
          to: [email],
          subject: purpose === 'manifest' ? 'Your YMR route manifest access code' : 'Your YMR bus ticket access code',
          text: `Your YMR ${purpose === 'manifest' ? 'route manifest' : 'bus ticket'} access code is ${code}. It expires in 10 minutes. If you did not request it, you can ignore this email.`,
          html: `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
          <body style="margin:0;padding:0;background-color:#f4efe8;font-family:Arial,Helvetica,sans-serif;color:#19191e">
          <div style="display:none;max-height:0;overflow:hidden;opacity:0">Your YMR transport verification code is ready.</div>
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="background-color:#f2ede6"><tr><td align="center" style="padding:32px 12px">
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:560px;background-color:#ffffff;border:1px solid #e3d8ca;border-radius:20px;overflow:hidden">
            <tr><td height="6" bgcolor="#f6811d" style="height:6px;font-size:0;line-height:0">&nbsp;</td></tr>
            <tr><td bgcolor="#19191e" style="padding:26px 30px;background-color:#19191e;color:#ffffff">
              <img src="https://ymrglobal.org/images/brand/ymr-high-quality-logo.webp" width="106" alt="YMR" style="display:block;width:106px;height:auto;border:0">
              <div style="padding-top:14px;font-size:11px;letter-spacing:2px;font-weight:700;color:#ffad66">TRANSPORTATION</div>
            </td></tr>
            <tr><td style="padding:34px 30px 30px">
              <p style="margin:0 0 10px;color:#a35b25;font-size:10px;font-weight:700;letter-spacing:2px">YMR 2026 &nbsp;·&nbsp; VERIFICATION</p>
              <h1 style="margin:0 0 10px;color:#19191e;font-size:32px;line-height:1.2">Your access code</h1>
              <p style="margin:0 0 24px;color:#625950;font-size:16px;line-height:1.6">Use this code to ${purpose === 'manifest' ? 'open your route manifests' : 'find your confirmed bus ticket'}.</p>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0"><tr><td align="center" bgcolor="#fff1e2" style="padding:24px 8px;background-color:#fff1e2;border:1px solid #f1c69e;border-radius:10px;color:#792f06;font-family:Arial,Helvetica,sans-serif;font-size:36px;font-weight:700;letter-spacing:8px;line-height:1.3">${code}</td></tr></table>
              <p style="margin:18px 0 0;color:#625950;font-size:13px;line-height:1.55">This code expires in 10 minutes. If you did not request it, you can ignore this email.</p>
            </td></tr>
            <tr><td bgcolor="#fff7ed" style="padding:18px 30px;background-color:#fff7ed;color:#76583e;font-size:10px;font-weight:700;letter-spacing:1px">YMR 2026 &nbsp;·&nbsp; City Takers</td></tr>
          </table></td></tr></table></body></html>`,
        }),
      });
      if (!mail.ok) {
        const mailError = await mail.text();
        console.error('Ticket recovery email delivery failed', { status: mail.status, response: mailError.slice(0, 500) });
        return json({ error: 'We could not send the verification code. Please try again shortly or contact YMR support.' }, 502);
      }
      return json(genericResponse);
    }
    if (body.action === 'ticket_recovery_verify' || body.action === 'manifest_recovery_verify') {
      const purpose = body.action === 'manifest_recovery_verify' ? 'manifest' : 'ticket';
      const email = normalizeEmail(body.email);
      const phone = normalizePhone(body.phone_number);
      const code = String(body.code || '').trim();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || phone.length < 7 || phone.length > 15 || !/^\d{6}$/.test(code)) {
        return json({ error: 'Enter the six-digit code sent to the booking email.' }, 400);
      }
      if (!recoveryPepper) return json({ error: 'Ticket recovery is not configured yet. Please contact YMR support.' }, 503);
      const { data: challenge, error: challengeLookupError } = await supabase.from('ymr_bus_ticket_recovery_codes')
        .select('id,code_hash,attempts').eq('purpose',purpose).eq('email', email).eq('phone_number', phone)
        .is('consumed_at', null).gt('expires_at', new Date().toISOString())
        .order('created_at', { ascending: false }).limit(1).maybeSingle();
      if (challengeLookupError) throw challengeLookupError;
      if (!challenge || Number(challenge.attempts) >= 5) return json({ error: 'That code has expired or is incorrect. Request a new code and try again.' }, 400);
      const candidateHash = await hashRecoveryCode(challenge.id, code, email, phone);
      let mismatch = candidateHash.length ^ String(challenge.code_hash || '').length;
      for (let i = 0; i < Math.max(candidateHash.length, String(challenge.code_hash || '').length); i += 1) {
        mismatch |= (candidateHash.charCodeAt(i) || 0) ^ (String(challenge.code_hash || '').charCodeAt(i) || 0);
      }
      if (mismatch !== 0) {
        const { error: attemptError } = await supabase.from('ymr_bus_ticket_recovery_codes').update({ attempts: Number(challenge.attempts) + 1 }).eq('id', challenge.id);
        if (attemptError) throw attemptError;
        return json({ error: 'That code is incorrect. Check the email and try again.' }, 400);
      }
      if (purpose === 'manifest') {
        const {data:batches,error:batchLookupError}=await supabase.from('ymr_bus_reservation_batches').select('reference,bus_id,coordinator_name,coordinator_email,coordinator_phone,status').eq('status','success').eq('coordinator_email',email).limit(100);
        if(batchLookupError)throw batchLookupError;
        const owned=(batches||[]).filter((b)=>normalizePhone(b.coordinator_phone)===phone);
        if(!owned.length)return json({error:'No confirmed route manifests were found for those details.'},404);
        const refs=owned.map((b)=>b.reference);
        const routeBusIds=[...new Set(owned.map((batch)=>String(batch.bus_id)))];
        const {data:fleet,error:fleetError}=await supabase.from('ymr_bus_fleet').select('id,bus_number,ymr_bus_routes!inner(route_name,route_code,departure_date)').in('id',routeBusIds).order('bus_number');
        if(fleetError)throw fleetError;
        if(!fleet?.length)return json({error:'No buses were found for this route. Please contact YMR support.'},404);
        const routeOrder=owned[0]?.bus_id;
        const {data:routeRecord,error:routeError}=await supabase.from('ymr_bus_fleet').select('route_order').eq('id',routeOrder).maybeSingle();
        if(routeError)throw routeError;
        if(!routeRecord)return json({error:'The coordinator route could not be found.'},404);
        const {data:allFleet,error:allFleetError}=await supabase.from('ymr_bus_fleet').select('id,bus_number,ymr_bus_routes!inner(route_name,route_code,departure_date)').eq('route_order',routeRecord.route_order).order('bus_number');
        if(allFleetError)throw allFleetError;
        const busIds=(allFleet||[]).map((bus)=>String(bus.id));
        const {data:rows,error:rowsError}=await supabase.from('bus_seat_reservations').select('bus_id,reservation_group_reference,route_name,bus_number,seat_number,ticket_id,departure_date,full_name,phone_number,email').in('bus_id',busIds).order('seat_number',{ascending:true});
        if(rowsError)throw rowsError;
        const { error: consumeError } = await supabase.from('ymr_bus_ticket_recovery_codes').update({ consumed_at: new Date().toISOString() }).eq('purpose','manifest').eq('email',email).eq('phone_number',phone).is('consumed_at',null);
        if(consumeError)throw consumeError;
        const grouped=new Map<string,any>();
        for(const bus of allFleet||[]){const route=Array.isArray(bus.ymr_bus_routes)?bus.ymr_bus_routes[0]:bus.ymr_bus_routes;grouped.set(String(bus.id),{bus_id:bus.id,bus_number:bus.bus_number,seats:[],route_name:route?.route_name||'',departure_date:route?.departure_date||''});}
        for(const row of rows||[]){grouped.get(String(row.bus_id))?.seats.push({ticket_id:row.ticket_id,seat_number:row.seat_number,full_name:row.full_name,phone_number:row.phone_number,email:row.email});}
        const first=owned[0];
        const route=Array.isArray(allFleet?.[0]?.ymr_bus_routes)?allFleet?.[0]?.ymr_bus_routes[0]:allFleet?.[0]?.ymr_bus_routes;
        return json({coordinator_name:first.coordinator_name||'Coordinator',route_name:route?.route_name||'Your route',buses:[...grouped.values()].sort((a,b)=>Number(a.bus_number)-Number(b.bus_number))});
      }
      const { data: emailMatches, error: reservationLookupError } = await supabase.from('bus_seat_reservations')
        .select('id,phone_number,route_name,bus_number,seat_number,ticket_id,departure_date,reservation_group_reference,payment_reference')
        .eq('email', email).order('seat_number', { ascending: true }).limit(100);
      if (reservationLookupError) throw reservationLookupError;
      const reservations = (emailMatches || []).filter((reservation) => normalizePhone(reservation.phone_number) === phone);
      if (!reservations.length) return json({ error: 'No confirmed tickets were found for those details.' }, 404);
      const groupReferences = [...new Set(reservations.map((item) => item.reservation_group_reference).filter(Boolean))];
      const bookingReferences = new Map<string, string>();
      if (groupReferences.length) {
        const { data: batches, error: batchError } = await supabase.from('ymr_bus_reservation_batches')
          .select('reference,group_ticket_id').in('reference', groupReferences).eq('status', 'success');
        if (batchError) throw batchError;
        for (const batch of batches || []) bookingReferences.set(batch.reference, batch.group_ticket_id);
      }
      const { error: consumeError } = await supabase.from('ymr_bus_ticket_recovery_codes')
        .update({ consumed_at: new Date().toISOString() }).eq('id', challenge.id).is('consumed_at', null);
      if (consumeError) throw consumeError;
      return json({ tickets: reservations.map((reservation) => ({
        route_name: reservation.route_name,
        bus_number: reservation.bus_number,
        seat_number: reservation.seat_number,
        ticket_id: reservation.ticket_id,
        departure_date: reservation.departure_date,
        booking_reference: reservation.reservation_group_reference ? bookingReferences.get(reservation.reservation_group_reference) || null : null,
      })) });
    }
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
      const coordinatorName = String(body.coordinator_name || '').trim();
      const normalizedPhone = String(phone_number || '').replace(/\D/g, '');
      if (String(access_code || '') !== accessCode) return json({ error: 'The coordinator access code is incorrect.' }, 403);
      if (!bus_id || String(bus_id).length > 100 || !Array.isArray(seat_numbers) || seat_numbers.length < 1 || seat_numbers.length > 55
          || seat_numbers.some((seat) => !Number.isInteger(seat) || seat < 1 || seat > 55)
          || new Set(seat_numbers).size !== seat_numbers.length
          || String(phone_number || '').trim().length > 40 || normalizedPhone.length < 7 || normalizedPhone.length > 15
          || String(email || '').trim().length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(String(email).trim())
          || !coordinatorName || coordinatorName.length > 120) {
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
      const { error: coordinatorNameError } = await supabase.from('ymr_bus_reservation_batches').update({ coordinator_name: coordinatorName }).eq('reference',reference);
      if (coordinatorNameError) throw coordinatorNameError;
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
