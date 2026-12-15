# Facebook + Instagram Lead Ads → Elite+ CRM — setup

Receiver (live): `https://wrkotkzgdzlpbbsgcoug.supabase.co/functions/v1/meta-leads`
Each lead-form submission becomes a CRM lead within seconds: Egypt team, auto-assigned to sales (Habiba),
linked to the CRM campaign whose **UTM campaign** equals the Meta campaign name, Telegram alert, 1-hour response timer.
A phone number already in the CRM gets a timeline note instead of a duplicate. Delivery log: table `meta_leadgen`.

## 1. Business verification (Meta Business Suite)
1. business.facebook.com → **Settings (⚙) → Business info / Security Centre → Start verification**.
2. Legal business name exactly as on the commercial register, address, phone, website `eliteplusclinic.com`.
3. Upload one official document (commercial register / tax card / utility bill in the company name).
4. Confirm by phone, email (an `@eliteplusclinic.com` address works best) or domain.
   Review usually takes 1–5 working days.

## 2. Page + Instagram in the business
- Business settings → Accounts → **Pages**: the Elite+ Facebook Page is owned by the business.
- **Instagram accounts**: the Elite+ Instagram (professional account) is connected to that Page.
- Instagram lead ads deliver through the linked Facebook Page, so one Page subscription covers both.

## 3. Developer app (developers.facebook.com)
1. **My Apps → Create app** → use case **Other** → type **Business** → name `Elite+ CRM` → choose the Elite+ business.
2. App settings → Basic: privacy policy URL `https://eliteplusclinic.com/privacy` (the website must have it),
   category, app icon. Copy the **App Secret** (Show) — you will paste it into Supabase yourself.
3. Add products: **Webhooks**.
4. Webhooks → object **Page** → **Subscribe to this object**:
   - Callback URL: the receiver URL above
   - Verify token: the same long random text you saved as `META_VERIFY_TOKEN` (≥ 16 characters)
   - Then subscribe to the field **leadgen**.
5. App review / permissions needed: `pages_show_list`, `pages_read_engagement`, `pages_manage_metadata`,
   `leads_retrieval` (and `ads_read` for campaign names). While the app is in Development mode it already works for
   people with a role on the app — enough for the clinic's own Page. Switch the app to **Live** after verification.

## 4. Page access token (long-lived)
1. Business settings → Users → **System users** → Add `crm-leads` (Admin) → Assign assets: the Page (full control)
   and the ad account (view).
2. **Generate token** → app `Elite+ CRM` → permissions above → expiry **Never**. Copy it once.
3. Subscribe the Page to the app (Graph API Explorer, as the system user / Page):
   `POST /{page-id}/subscribed_apps?subscribed_fields=leadgen`.
4. Lead Access Manager (Business settings → Integrations → Leads access): allow the `Elite+ CRM` app / system user.

## 5. Secrets in Supabase (Edge Functions → Secrets) — typed by the owner, never sent in chat
| Name | Value |
|---|---|
| `META_APP_SECRET` | App Secret from step 3 |
| `META_VERIFY_TOKEN` | Your random verify token (also typed in Meta's webhook screen) |
| `META_PAGE_TOKEN` | System-user token from step 4 |

## 6. Test
Meta's **Lead Ads Testing Tool** (developers.facebook.com/tools/lead-ads-testing) → choose the Page and form →
**Create lead**. Within seconds: the lead appears in the CRM (Clients → New), the timeline shows "📣 Instagram/Facebook —
ad lead form", Telegram gets an alert, and `meta_leadgen` shows `done`. Delete the test lead afterwards.

## Naming rule for campaigns
Name each Meta campaign exactly like its CRM campaign's UTM campaign, e.g. `EG_HT_LEADFORM_2026-12_01`,
so leads, bookings and revenue are counted per campaign in **Ad Campaigns**.
