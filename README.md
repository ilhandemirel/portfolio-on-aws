# Portfolio on AWS

[![ci](https://github.com/ilhandemirel/portfolio-on-aws/actions/workflows/ci.yml/badge.svg)](https://github.com/ilhandemirel/portfolio-on-aws/actions/workflows/ci.yml)

The infrastructure behind **[ilhandemirel.com](https://ilhandemirel.com)**: a static site on S3 and CloudFront that moves itself to Vercel when AWS is unavailable, and moves back when AWS recovers.

![The site's X-Ray view: the visitor's own request travelling through Cloudflare DNS, CloudFront and S3](docs/live-architecture.png)

*The site draws its own architecture with live measurements. Open it and press `x`.*

## Try the failover

No accounts or dependencies needed, only Node 22:

```bash
npm run demo
```

It plays a full outage against an in-memory DNS zone and two fake clouds, using the same probe, policy, DNS and Worker code as everything else here:

```text
        *** AWS goes down ***
14:10   visitors: served by vercel   [watchdog started: event]
          DNS -> vercel
            delete CNAME example.com -> d111.cloudfront.example
            create A example.com -> 192.0.2.10
            update CNAME www.example.com -> cname.vercel.example
            open: AWS is down: site moved to Vercel
            alert: AWS is down - site moved to Vercel
```

## Architecture

```mermaid
flowchart LR
  V([Visitor]) --> DNS[Cloudflare DNS]
  DNS -->|normally| CF[CloudFront]
  DNS -.->|AWS down| VC[Vercel standby]
  CF --> S3[(S3, private)]
  CF -->|/api| L[Lambda]
  L -->|copies published content| VC

  W[Cloudflare Worker<br/>every 5 min] -->|probe| CF
  W -->|probe| VC
  W -->|only if something is wrong| GH[GitHub Actions<br/>watchdog]
  GH -->|rewrites records| DNS
  GH --> I[GitHub issue + e-mail]
  W -->|heartbeat| L
  L --> CW[CloudWatch alarm<br/>when the heartbeat stops]
```

| Situation | What happens |
|---|---|
| AWS down, Vercel healthy | DNS moves to Vercel, owner is alerted |
| AWS healthy again | DNS returns after three healthy checks, about 15 to 20 minutes |
| Both down | DNS is left alone, owner is alerted, checks continue |
| DNS points at a dead cloud while AWS is fine | DNS moves to AWS |
| DNS cannot be changed (revoked token) | Owner is alerted, the run turns red, the next check retries |
| Site moved to Vercel by hand | Respected: no automatic return |
| The watchdog itself stops | CloudWatch alarm after 20 minutes without a heartbeat |

## Design decisions

**The failover runs outside AWS.** The site once went down because the whole AWS account was unavailable, and I had to switch DNS by hand. Route 53 health checks or a Lambda would have been down with it. So the clock is on Cloudflare, the action is on GitHub, and the first alert is a GitHub issue.

**GitHub cron is not a clock.** The watchdog used to be a GitHub job scheduled every 10 minutes. The heartbeat alarm showed that it really ran 3 to 8 times a day. Now a Cloudflare Worker keeps time and starts the job only when there is work, which also saves CI minutes.

**One policy, two callers.** [`src/decide.mjs`](src/decide.mjs) is a pure function from health to plan. The Worker uses it to decide whether to start the job, and the job uses it to act, so they cannot disagree.

**Least privilege.** The Worker can start one repository's workflows but holds no DNS token. The DNS token can edit one zone. Deployments and alerts use GitHub OIDC, so no AWS keys are stored.

**The standby stays current.** Content published on one cloud is copied to the other straight away ([`src/handlers.mjs`](src/handlers.mjs)).

**Private objects have two locks.** The edge router refuses them, and the bucket policy denies them. A security test of my own site showed why: the first router compared the raw path, and `/%70rivate/` walked past it.

**The cost badge is nearly free.** Cost Explorer charges $0.01 per request, so [`src/cost.mjs`](src/cost.mjs) caches the answer for a week.

## What is here

| Path | |
|---|---|
| [`src/`](src) | probe, policy, DNS switch, watchdog, API handlers, cost badge |
| [`worker/`](worker) | Cloudflare Worker: the 5-minute clock |
| [`infra/cloudfront/`](infra/cloudfront) | edge router |
| [`infra/policies/`](infra/policies) | bucket policy, keyless GitHub deployment role (`{{placeholders}}` to fill in) |
| [`infra/monitoring.yaml`](infra/monitoring.yaml) | CloudFormation: heartbeat metrics, alarms, alert role |
| [`examples/`](examples) | the two GitHub workflows: deploy and watchdog |
| [`demo/`](demo) | the outage simulation |
| [`test/`](test) | 35 tests, including interrupted DNS switches, revoked tokens and forged log lines |

This is a cleaned-up extract. The site's own repository is private because it also holds the admin panel, visitor analytics and content. Names are generic here, and the live alarms are created by scripts rather than by this CloudFormation template.

## Use it for your own site

1. Serve `GET /api/health` → `{"platform": "aws"}` (or `"vercel"`) from both clouds, uncached.
2. Copy `.env.example` to `.env`, fill it in, and run `npm run check`. It reads the state and changes nothing.
3. Add [`examples/github-actions-watchdog.yml`](examples/github-actions-watchdog.yml) as `.github/workflows/watchdog.yml`, with the same settings as repository variables and secrets, and create the labels `failover` and `outage`.
4. Deploy the Worker from `worker/`, and `infra/monitoring.yaml` if you want the heartbeat alarm.

## Limits

- Automatic failover has been tested in simulation and the live checks run every 5 minutes, but no real outage has triggered it since it was built.
- Switching takes minutes, not seconds: up to 5 to notice, then the job's start-up, then a 60-second DNS TTL.
- The apex record changes type between clouds, so it is deleted and then created. If the second step fails, the next check repairs it.
- The return to AWS counts healthy checks since the failover, not strictly consecutive ones.

## License

[MIT](LICENSE)
