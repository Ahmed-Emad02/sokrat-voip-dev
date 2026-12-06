# ElevenLabs Voice Agents — Implementation Plan

**Status:** Plan only (2026-12-06). Deferred; nothing below is implemented yet.
**Builds on:** the SIP-hosted AI agent path described in
[`ai-voice-agents-cloud-stt-report.md`](ai-voice-agents-cloud-stt-report.md)
(`ai_agents`, `ai_sessions`, `[ai-agent]`, `[ai-agent-dial]`/`[ai-agent-connect]`,
AstDB `AI_AGENT/<id>/*`, Call Quality → AI Agents tab). That path works but never
had a real provider; ElevenLabs becomes that provider.

## Goal

ElevenLabs voice agents answer calls on the PBX, configured entirely in Sokrat
with the same single ElevenLabs API key already used for transcription and
evaluation:

- Reachable from **any inbound route** (DIDs, GSM dongles), from **internal
  extensions** (dial an agent number), and as a destination of IVR options,
  ring-group / queue failover and time conditions.
- All behaviour configurable in Sokrat: context and script, first message,
  language (Egyptian Arabic by default), voice, model, max call length,
  transfer rules to PBX extensions / ring groups / queues, end-call rules,
  fallback destination.
- Agent calls appear in Call History with recordings, flow into Call Quality
  (transcription + evaluation) and into the cost calculator.

## Decisions to confirm before building

1. **Managed vs linked agents.** Recommended: Sokrat creates and fully manages
   the ElevenLabs agent (all settings in Sokrat, pushed via API). Alternative:
   link an agent built in the ElevenLabs dashboard by agent id (Sokrat only
   routes calls). Plan below assumes *managed*, with *link existing* as an
   option on the same form.
2. **Test environment.** Live verification needs an ElevenLabs key on a server
   with a public IP and the RTP port range forwarded (see Network).

## Architecture

```
Caller (dongle / DID / extension)
   │  inbound route / dongle target / agent number  →  ai-agent,<id>,1
   ▼
Asterisk [ai-agent] ── Dial(PJSIP/<agent_number>@elevenlabs-trunk)
   │   SIP over TCP 5060 (or TLS 5061), digest auth, G.711 / G.722 RTP
   ▼
ElevenLabs SIP (sip.rtc.elevenlabs.io) → phone number <agent_number> → agent
   │
   └── transfer_to_number → SIP REFER sip:<target>@<pbx>  → Asterisk blind
       transfer of the caller to the extension / ring group / queue
```

### ElevenLabs side (API, `xi-api-key`)

- **Agent** — `POST /v1/convai/agents/create`, later `PATCH /v1/convai/agents/{id}`:
  - `conversation_config.agent.prompt.prompt` — system prompt built from the
    Sokrat fields (persona, business context, script, rules, transfer guidance).
  - `conversation_config.agent.prompt.llm` — model (reuse the curated list in
    `lib/ai/elevenlabs-agent.js`).
  - `conversation_config.agent.first_message`, `conversation_config.agent.language` (`ar`).
  - `conversation_config.tts.voice_id`, `tts.model_id` (e.g. `eleven_v4_turbo`),
    `asr.user_input_audio_format` / `tts.agent_output_audio_format` = `ulaw_8000`.
  - `conversation_config.conversation.max_duration_seconds`.
  - `prompt.built_in_tools.end_call` and `prompt.built_in_tools.transfer_to_number`
    with `transfer_rules` → `provider_configs[{type:"sip_trunk", config:{type:"sip_cold_refer_transfer",
    transfer_destination:{type:"sip_uri", destination:"sip:<target>@<pbx-host>"}}}]`.
- **Phone number (SIP trunk)** — `POST /v1/convai/phone-numbers`:
  `provider:"sip_trunk"`, `phone_number` = a per-agent identifier (e.g.
  `+sokrat<id>` or the agent's PBX number; must match the INVITE To user exactly),
  `label`, `agent_id`, `inbound_trunk_config.credentials {username,password}`
  (digest; recommended over IP allowlists), `media_encryption:"allowed"`.
  Response: `phone_number_id`.
- Store `el_agent_id`, `el_phone_number_id`, `el_phone_number` on `ai_agents`.
- Delete / deactivate in Sokrat → delete or unassign the phone number and agent.

### Asterisk side

- New managed PJSIP trunk `elevenlabs-trunk` (written by Sokrat into its own
  include file, like the federation and supervisor configs):
  - `aor` contact `sip:sip.rtc.elevenlabs.io:5060;transport=tcp` (TLS 5061 option).
  - `outbound_auth` with the generated digest credentials (realm `LiveKit`, MD5).
  - `allow=ulaw,alaw,g722`, `dtmf_mode=rfc4733`, `rtp_symmetric=yes`,
    `force_rport=yes`, `rewrite_contact=yes`, `direct_media=no`.
  - `allow_transfer=yes` and a dedicated transfer context
    `[ai-agent-transfer]` so incoming REFERs can only reach allowed targets
    (extensions, ring groups, queues the agent is configured for).
  - Uses the TCP transport (exists on 5066 today) with `external_media_address`
    / `external_signaling_address` set from the server's public IP.
- `[ai-agent]` handler (existing) gets the ElevenLabs branch:
  `Dial(PJSIP/${AI_EL_NUMBER}@elevenlabs-trunk,60,b(ai-agent-headers^s^1))`
  where the pre-dial handler adds `X-` headers (caller number, dialled line /
  dongle, Sokrat uniqueid). ElevenLabs exposes them as `{{sip_*}}` dynamic
  variables; `system__caller_id` and `system__called_number` are automatic.
- Recording: MixMonitor on the caller leg before Dial (same mechanism as normal
  calls) so the call shows in Call History with audio.

### Routing (reachable from everywhere)

- **Destination type "AI Agent"** in every Sokrat destination picker: inbound
  routes, dongle direct targets, IVR options, ring-group/queue failover, time
  conditions, PBX canvas. Value: `ai-agent,<id>,1` (already understood by the
  dialplan; register as an Issabel Custom Destination too so Issabel's own
  pickers list it).
- **Agent number** per agent (e.g. 8001–8099, validated against
  extensions/ring groups/queues via `lib/federation-numbering.js` style checks).
  Generated into `[from-internal-custom]`: `exten => 8001,1,Goto(ai-agent,<id>,1)`.
  Agents can then be dialled from extensions, transferred to, or used as
  speed-dial / BLF targets.
- Outbound AI campaigns (existing `[ai-agent-dial]`) reuse the same trunk.

### Sokrat UI (Call Quality → AI Agents, revamped)

Form fields: name, enabled, agent number, language, voice (list from
`GET /v1/voices`), model, first message, context and script, rules /
"never say", transfer rules (condition text → extension / ring group / queue),
end-call rule, max duration, after-hours behaviour, fallback destination,
recording disclosure. Buttons: **Save & sync to ElevenLabs**, **Test call from
an extension**, **Link existing ElevenLabs agent** (paste agent id). Status
badge: synced / not synced / ElevenLabs error.

A **Connection** card (once per server): public IP / NAT check, SIP trunk
status (`pjsip show endpoint elevenlabs-trunk`, OPTIONS qualify), RTP range
reminder, credential regeneration.

### History, quality and cost

- `ai_sessions` row per call (exists): agent, uniqueid, ElevenLabs
  conversation id (from the BYE `attributes_to_headers` or by matching
  `system__call_id`), outcome (completed / transferred / failed), transfer
  target, duration.
- Call History: destination shows `AI Agent: <name>` and, when transferred,
  the path `AI Agent → 101 (Name)` using `lib/cdr-call-path.js`.
- Call Quality: agent calls are transcribed/evaluated like any other call;
  optionally pull ElevenLabs' own transcript via
  `GET /v1/convai/conversations/{id}` instead of re-transcribing (saves Scribe cost).
- Cost calculator: add a voice-agent section — minutes per month × per-minute
  agent price + LLM cost (read real cost from the conversation record:
  `metadata.cost_fiat` / `charging.llm_price`, already parsed by
  `fetchConversationCost`). Per-minute price still to be confirmed (the billing
  page was not readable when this plan was written).

## Phases

1. **Trunk + one managed agent (MVP).** DB columns, ElevenLabs agent + phone
   number create/update/delete, managed PJSIP trunk, `[ai-agent]` ElevenLabs
   branch, agent number dialplan, test call from an extension. Verify audio both
   ways, DTMF (RFC 4733), hang-up from either side.
2. **Routing everywhere.** "AI Agent" destination in inbound routes, dongle
   targets, IVR, failover, time conditions and the PBX canvas; Issabel custom
   destination registration.
3. **Transfers.** `transfer_to_number` rules → SIP REFER into
   `[ai-agent-transfer]`; restrict to configured targets; NOTIFY sipfrag;
   Call History path.
4. **Context, history, quality, cost.** X- headers / dynamic variables
   (caller history from CRM/contacts optional), `ai_sessions` + conversation id,
   ElevenLabs transcript import, voice-agent costs in the calculator.
5. **Hardening.** TLS transport + SRTP option, concurrency limits per agent,
   after-hours schedules, failure fallback (trunk down → fallback destination),
   audit log entries, Arabic/RTL UI pass, docs.

## Files expected to change

`lib/ai/elevenlabs-agent.js` (agent/phone-number/voices API), new
`lib/ai/elevenlabs-voice.js` (prompt builder, sync), `routes/ai-evaluation.js`
(agents API), `views/quality.ejs` (AI Agents tab), `server.js` (schema,
trunk/dialplan writers, destination lists), `/etc/asterisk` managed includes
(trunk, `[ai-agent]` branch, transfer context, agent numbers), destination
pickers in `views/scripts/config-page.ejs` and `public/js/pbx-canvas-*.js`,
`lib/cdr-call-path.js`, `lib/ai/elevenlabs-pricing.js`, tests for each.

## Network requirements (per client server)

- Outbound TCP 5060 (or TLS 5061) to `sip.rtc.elevenlabs.io`.
- RTP: ElevenLabs uses UDP 10000–60000; the PBX's RTP range (e.g. 10000–20000)
  must be reachable from the internet (router port forward) and
  `external_media_address` set to the public IP. Symmetric RTP helps but is
  not guaranteed through every NAT.
- Enterprise-only static range `199.88.252.0/24` if a client firewall needs
  allowlisting; otherwise rely on digest auth (ElevenLabs IPs change).

## Testing

- Unit: prompt builder, sync payloads (fake ElevenLabs API like
  `test/ai-elevenlabs-agent.test.js`), dialplan/trunk writers, destination
  validation, REFER target restriction.
- Live (needs key + public RTP): extension → agent number; dongle inbound →
  agent; agent transfer to extension / ring group; caller hang-up; agent
  end_call; trunk down → fallback; Call History row + recording; evaluation
  of the agent call; cost recorded.

## Risks / open questions

- NAT/RTP on client sites is the main deployment risk.
- REFER behaviour with Asterisk 18 PJSIP on a callee-side dialog needs a live
  check (fallback: `sip_cold_conference_transfer` or an agent tool that hits a
  Sokrat webhook which redirects the channel via AMI).
- Per-minute voice agent price to confirm before the calculator section.
- Egyptian Arabic voice quality: pick/test voices; `eleven_v4_turbo` vs
  `eleven_multilingual_v2` latency/accent trade-off.

## References

- SIP trunking guide: https://elevenlabs.io/docs/agents-platform/phone-numbers/sip-trunking
- SIP reference: https://elevenlabs.io/docs/eleven-agents/phone-numbers/sip-reference
- Create phone number: https://elevenlabs.io/docs/api-reference/phone-numbers/create
- Transfer to number tool: https://elevenlabs.io/docs/eleven-agents/customization/tools/system-tools/transfer-to-number
- Dynamic variables: https://elevenlabs.io/docs/eleven-agents/customization/personalization/dynamic-variables
- Create agent: https://elevenlabs.io/docs/api-reference/agents/create
- Agents pricing: https://elevenlabs.io/pricing/agents
