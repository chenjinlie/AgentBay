## Summary

<!-- What changed and why? Link related issues. -->

## Checklist

- [ ] Rule changes validate against `rules/schema.json` (required fields, allowed `riskTier`, no extra properties), with rationale for each tier.
- [ ] Paths are portable: `~/...` roots and relative rule patterns only — zero personal usernames, drive letters, or machine-specific absolute paths.
- [ ] Security invariants preserved: loopback-only binding, per-launch token + `HttpOnly; SameSite=Strict` cookie, no-CORS with strict Host/Origin checks, symlink/junction rejection, trash never falls back to `rm`, no direct mutation of Antigravity/Codex/WorkBuddy SQLite, zero `innerHTML`, strict CSP.
- [ ] `npm run build && npm run typecheck && npm test` passes.
