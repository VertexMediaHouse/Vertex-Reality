# The Universe — Channel Partner kit

Each channel partner (CP) gets a tagged landing-page link. Enquiries from it are
captured in the CRM as referral leads credited to that CP.

## 1. Landing page link

The public project page is already live in the CRM:

    https://<crm-host>/p/the-universe

Add a `?cp=` tag per partner, URL-encoded:

    https://<crm-host>/p/the-universe?cp=Shree%20Realty

The tag does two things: the page shows "Presented by Shree Realty", and every
enquiry submitted from that link is captured as a `referral` lead with
`referral_detail = Shree Realty`. Filter leads by that value to see one CP's
pipeline. Without the tag the page behaves exactly as before.

## What is deliberately not built

- No per-CP login or CP portal: the `?cp=` tag covers the attribution the launch needs.
