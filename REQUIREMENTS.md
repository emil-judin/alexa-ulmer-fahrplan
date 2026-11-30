# Requirements - Spatzenbus (Alexa skill)

German (de-DE) Alexa skill for public transport in Ulm/Neu-Ulm. It answers when to leave
and how to get to saved places by bus or tram, using live public-transport data.
Kept deliberately small: one home, a few places, SWU network only, distributed in Germany (DE).

Status: agreed 2026-11-04. Skill name "Spatzenbus", invocation name "spatzen bus".

## 1. Scope

**In scope**
- One home stop per Amazon account, with walking time from the front door.
- Saved places from a fixed list (with built-in and user-defined nicknames), each pointing to a destination stop.
- Questions about the next departure, when to leave, the next departures, and the full route (incl. changes).
- Setup and changes by voice. Stored per Amazon account.
- Stops of the SWU network only (Ulm, Neu-Ulm, Senden; the SWU stop list has 350 entries incl. stops of partner operators; depots and stops unknown to EFA-BW are dropped).

**Out of scope**
- Stops outside the SWU network, Germany-wide search.
- Trips that don't start at home (e.g. "von der Arbeit nach Hause").
- Several homes per account, per-voice-profile data.
- Reminders/notifications, Echo Show screens (APL), fares, disruption notices.

## 2. Data sources

| Source | Used for | When |
|---|---|---|
| EFA-BW, `https://www.efa-bw.de/mobidata-bw/XML_TRIP_REQUEST2` (JSON via `outputFormat=rapidJSON`, `useRealtime=1`) | All journey queries and the reachability check on save | Runtime |
| SWU Mobility API, `https://api.swu.de/mobility/v1/stop/attributes/BaseData` | List of stops in the network (names, stop numbers) | Build time (script) |
| EFA-BW, `XML_STOPFINDER_REQUEST` | Confirms each stop ID and adds the town name | Build time (script) |

- No API keys. EFA-BW data is licensed "Datenlizenz Deutschland - Namensnennung 2.0"; attribution ("Fahrplandaten: NVBW / MobiData BW") goes into the skill description.
- Stop IDs are DHIDs without platform, e.g. `de:08421:1058` (Ulm, Ostplatz), `de:09775:1743` (Hochschule Neu-Ulm). The ID is taken from the SWU platform code where available, otherwise built from the SWU stop number with the district prefixes `de:08421` (Ulm), `de:09775` (Landkreis Neu-Ulm), `de:08425` (Alb-Donau-Kreis) and confirmed via EFA-BW.
- EFA times are UTC (`…Z`) and must be spoken in Europe/Berlin time.

## 3. Places

- **FR-P1** Fixed place list, each with built-in nicknames:

  | Place | Built-in nicknames |
  |---|---|
  | Arbeit | Büro, Job, Firma, Arbeitsplatz |
  | Uni | Universität, Hochschule, Vorlesung |
  | Schule | Berufsschule |
  | Stadt | Innenstadt, Zentrum, Stadtmitte, City |
  | Bahnhof | Hauptbahnhof, Zug |
  | Sport | Training, Fitnessstudio, Gym, Verein |
  | Einkaufen | Supermarkt, Shopping, Einkauf |
  | Arzt | Doktor, Praxis |
  | Freunde | Kumpels |
  | Familie | Eltern, Oma, Opa |

- **FR-P2** A place only exists for a user after they assign a stop to it.
- **FR-P3** Users can add their own nicknames to a place ("Alexa, sag spatzen bus, Werkstatt heißt auch Arbeit"; max 40 chars, up to 10 per place). They are stored with the place and registered with Alexa on the first open-session turn without another `Dialog.*` directive (`Dialog.UpdateDynamicEntities`). Matching also falls back to the stored list in code.
- **FR-P4** A nickname may belong to only one place; adding a duplicate asks which place should keep it.

## 4. Setup and settings (by voice)

- **FR-S1** First launch without a saved home starts setup: home stop → walking time in minutes → offer to save a first place.
- **FR-S2** Stops are recognised only from a generated slot type containing the SWU network stops (value ID = stop DHID, plus generated variants such as "Uni Süd" for "Universität Süd"). There is no free-text or Germany-wide search.
- **FR-S3** If Alexa's match is ambiguous (e.g. "Rathaus" → Rathaus Ulm, Rathaus Neu-Ulm, Altes Rathaus …), ask among up to 3 options; with more, ask for the exact name. Unrecognised input is asked again.
- **FR-S4** Before saving, confirm with the full name including the town: "Ich speichere Arbeit: Rathaus Ulm. Richtig?" (or "Ostplatz in Ulm" when the town is not already part of the stop name).
- **FR-S5** On saving a place, run one journey query from home. With no connection or more than 90 minutes travel time, warn and ask again for confirmation.
- **FR-S6** Commands (examples):
  - "Mein Zuhause ist Ostplatz" / "Ich wohne an der Haltestelle …" - set home
  - "Ich laufe vier Minuten zur Haltestelle" - set walking time
  - "Meine Arbeit ist Rathaus Ulm" - set/replace a place
  - "Lösche Uni" - delete a place
  - "Welche Orte kennst du?" - read back home, walking time, places and nicknames
  - "Werkstatt heißt auch Arbeit" - add a nickname
  - "Lösche alle meine Daten" - delete the profile (with confirmation)

## 5. Questions and answers

- **FR-Q1** If a query names no place, ask "Wohin möchtest du?" (dialog slot elicitation).
- **FR-Q2** Departures the user can no longer reach are never offered: the journey request starts at *now + walking time*.
- **FR-Q3 Short answer: next departure.** "Wann kommt der nächste Bus in die Stadt?" → line and departure time, plus minutes until departure and delay if any. With changes, only the first line plus the number of changes.
  > "Der nächste Bus in die Stadt, Linie 4, fährt in 12 Minuten, um 07:47 Uhr, 2 Minuten verspätet."
- **FR-Q4 Short answer: when to leave.** "Wann muss ich los zur Arbeit?" → leave time = departure − walking time.
  > "Du musst in 6 Minuten los. Linie 4 fährt um 07:47 Uhr."
  > (≤ 1 minute) "Du musst jetzt sofort los. …"
- **FR-Q5 Next departures.** "Wann fahren die nächsten Busse zur Uni?" → the next 3 journeys, short form each.
- **FR-Q6 Full route.** "Wie komme ich zur Uni?" → each leg with line, departure stop and time, change stop and arrival time.
  > "Du nimmst um 07:47 Uhr die Linie 4 bis Ehinger Tor, an 07:58 Uhr. Dort steigst du um in die Straßenbahn Linie 2 um 08:02 Uhr und bist um 08:14 Uhr an der Universität Süd."
- **FR-Q7** "Bus" vs "Straßenbahn" follows the vehicle type from EFA. Delays ≥ 1 minute and early departures ≥ 1 minute are mentioned.
- **FR-Q8** A query for a place that is not set: "Arbeit hast du noch nicht gespeichert. Sag zum Beispiel: speichere Arbeit als Rathaus Ulm."

## 6. General behaviour

- **FR-G1** All speech in German. Times as Berlin local time ("um 07:47 Uhr", pronunciation verified in the simulator, SSML if needed).
- **FR-G2** Help lists the main questions and settings commands.
- **FR-G3** Every failure gets a German message (network, timeout, HTTP error, invalid JSON, no journey found, storage error) and a log entry with the cause.
- **FR-G4** Query answers end the session; setup dialogs keep it open.

## 7. Non-functional requirements

- **NFR-1** Answer within ~3 s (Alexa limit 8 s): one EFA call per query; EFA timeout 5 s.
- **NFR-2** Correct times regardless of server time zone (Lambda runs in UTC).
- **NFR-3** Dependencies: `ask-sdk-core`, `ask-sdk-model`, and Node's built-in `https`/`zlib`. DynamoDB persistence uses a small custom adapter (`lambda/store.js`) that uses the runtime's built-in AWS SDK v2 on Alexa-hosted Node 16 and automatically falls back to AWS SDK v3 on Node 18+.
- **NFR-4** Small codebase: roughly double the current size at most.
- **NFR-5** Personal data stored: home and place stops, walking time, nicknames. Nothing else; deletable by voice (FR-S6).

## 8. Storage and testing

**Profile record** (DynamoDB, key = Alexa userId):
```json
{
  "version": 1,
  "home": { "stopId": "de:08421:1058", "name": "Ostplatz", "town": "Ulm", "walkMinutes": 4 },
  "places": {
    "arbeit": { "stopId": "de:08421:1002", "name": "Rathaus Ulm", "town": "Ulm", "nicknames": ["werkstatt"] },
    "uni":    { "stopId": "de:08421:1240", "name": "Universität Süd", "town": "Ulm", "nicknames": [] }
  }
}
```

**Testing**
- **T-1** Local test script calls the handler with fake request envelopes, using an in-memory store preloaded with a test profile (debug mode), so no voice setup and no DynamoDB is needed.
- **T-2** Live run against EFA-BW, plus simulated failures (HTTP error, network error, retry on socket hang up, invalid JSON, no journey).
- **T-3** Each case checks the answer and reports pass/fail; exit code ≠ 0 on failure.
- **T-4** Health check: home and place stop IDs of the test profile still resolve in EFA-BW.
- **T-5** Stop-list generator script probes district prefixes for stops without SWU platform IDs, reports stops unknown to EFA-BW (skipped), and disambiguates duplicate names by appending the town.

## 9. Name

- Skill name "Spatzenbus", invocation name "spatzen bus" (two words recognise more reliably; fall back to "spatzenbus" if Alexa does not pick it up).

## 10. Build order

1. EFA-BW client and journey queries with a fixed test profile (FR-Q*, T-1-T-3).
2. Stop-list and interaction-model generator (`scripts/build-model.js`) with place and stop slots.
3. Voice setup, DynamoDB storage, settings commands (FR-S*).
4. User nicknames (FR-P3, FR-P4).
