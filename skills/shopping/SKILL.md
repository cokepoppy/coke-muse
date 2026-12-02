---
name: shopping
description: Multi-source product search and Link by Stripe single-use virtual card checkout.
---
# Shopping Playbook

1. Read `~/memory/shopping/PROFILE.md` first for sizing, brand preferences, delivery rules, and allergy/material constraints.
2. Never invoke `browser.open` on blocked first-party Meta domains (`facebook.com`, `instagram.com`); use native CLI connectors instead.
3. Every purchase checkout MUST request a single-use merchant-locked virtual card via Sentinel (`is_payment=true`). Pre-approval or `Always allow` is strictly forbidden.
