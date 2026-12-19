# Bus reservation payments

The page sends passenger details to the `bus-payments` Edge Function. The function creates a seat hold, initializes Paystack with the server-calculated route fare, and records a reservation only after Paystack verification. A hold is released only after Paystack reports a final failed, abandoned, or reversed status; this prevents a delayed successful payment from losing its seat. The browser never receives the Paystack secret key.

New Paystack transaction references use `YMR-BUS-<UUID>` so bus payments are easy to identify alongside other YMR payment integrations. The reservation ticket ID remains a separate per-seat code, such as `ILA-02-09`. The function continues to accept older `YMR-<UUID>` references for checkouts already in progress.

## Local setup

1. Run `bus-payments.sql` in the Supabase SQL editor. It sets the seat limit to 60, adds holds and payment references, and removes the old anonymous reservation insert permission. If you already ran an earlier version, run the updated file again so the confirmation function and seat availability view are replaced.
2. Run `bus-bulk-reservations.sql` in the SQL editor to add atomic multi-seat holds, coordinator batch records, and group ticket manifests. It preserves the one-seat-per-contact rule for individual reservations while allowing a coordinator's contact to be attached to several seats in one paid batch.
3. Run `bus-checkout-resume.sql` to save Paystack checkout links for pending payments. This lets a coordinator return to the same checkout if seats are held during an earlier attempt. Checkouts created before this migration cannot be backfilled; their original Paystack link must be reopened.
4. Copy `functions/bus-payments/.env.example` to `functions/bus-payments/.env.local` and fill in the Supabase URL/service role key. Leave the Paystack secret blank until it is provided.
5. Start the function with the Supabase CLI: `supabase functions serve bus-payments --env-file supabase/functions/bus-payments/.env.local`.
6. In the website's `.env.local`, set `PUBLIC_SUPABASE_FUNCTIONS_URL=http://127.0.0.1:54321/functions/v1`, then start the website at `http://localhost:4321`. The public Supabase URL and publishable key are read from the existing Astro environment configuration.

When the Paystack secret is available, add it to the Edge Function environment as `PAYSTACK_SECRET_KEY`. Set `PAYSTACK_ALLOWED_ORIGIN` and `PAYSTACK_CALLBACK_ORIGIN` to the exact site origin. Configure Paystack's webhook URL as `https://YOUR_PROJECT.supabase.co/functions/v1/bus-payments`; signed successful payment events are verified and saved even if the customer closes the checkout tab before returning to the site. The browser callback also verifies the reference, retries confirmation when the database is temporarily unavailable, and opens the ticket only after the database confirms the reservation. Never put the secret in an Astro `PUBLIC_` variable, a browser script, or a checked-in environment file.

Coordinator bulk reservations are closed by default. To open them for the short booking window, set `YMR_BULK_RESERVATIONS_ENABLED=true`, create a private `YMR_BULK_RESERVATION_ACCESS_CODE` for the coordinators, and set `YMR_BULK_RESERVATIONS_CLOSE_AT` to an explicit ISO-8601 timestamp with its timezone. Add these as Edge Function secrets in Supabase (and to `.env.local` for local use), then redeploy the function. The page lets coordinators select multiple seats on one bus, charges the route fare multiplied by the seat count, and displays one paid group manifest with a unique ticket ID for every seat. Turn the feature off after the cutoff by setting the enabled variable to `false`.

## Updating an existing dashboard deployment

If the function and SQL were already deployed, apply `bus-checkout-resume.sql` in SQL Editor and redeploy `supabase/functions/bus-payments/index.ts` from Edge Functions. The current function logs the Paystack reference and database error code (without passenger contact details) when confirmation fails. After deployment, use a test-mode Paystack transaction and confirm that `bus_seat_reservations` gains a row with `payment_status = 'success'` and a non-empty `payment_reference`; the success popup is shown after that confirmation response returns.

Before enabling real transactions, deploy the Edge Function and SQL changes to the intended Supabase project, configure the production callback/origin, and run a low-value end-to-end payment. This repository change does not publish the site or change its live Coming Soon page.
