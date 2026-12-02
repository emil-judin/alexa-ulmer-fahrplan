<p align="center">
  <img src="assets/icons/icon.svg" alt="Spatzenbus Icon" width="128" height="128">
</p>

# Ulmer Spatzenbus (Alexa Skill)

German Alexa skill for real-time bus and tram departures in the Stadtwerke Ulm/Neu-Ulm (SWU) public transport network.

The skill remembers your home stop, walking time from the front door, and saved places (such as *Arbeit*, *Uni*, *Stadt*, *Bahnhof*), configured by voice.

> **Note:** Independent open-source skill, not affiliated with SWU or DING.

## Features

- **When to leave:** Automatically subtracts your walking time from the next reachable departure.
- **Next departure & upcoming connections:** Reports line, departure time, delays or early departures, and number of transfers.
- **Full route:** Step-by-step directions with platform, direction, transfers, and arrival time.
- **Voice setup:** Configure or delete your home stop, walking time, saved places, and custom nicknames by voice.
- **SWU stop network:** 321 verified stops across Ulm, Neu-Ulm, and surrounding areas.

### Example Utterances (German)

- *"Alexa, öffne ulmer spatzenbus"*
- *"Alexa, frag ulmer spatzenbus, wann muss ich los zur Arbeit"*
- *"Alexa, frag ulmer spatzenbus, wann kommt der nächste Bus in die Stadt"*
- *"Alexa, frag ulmer spatzenbus, wann fahren die nächsten Busse zur Uni"*
- *"Alexa, frag ulmer spatzenbus, wie komme ich zum Bahnhof"*
- *"Alexa, sag ulmer spatzenbus, meine Arbeit ist Rathaus Ulm"*
- *"Alexa, sag ulmer spatzenbus, ich laufe vier Minuten zur Haltestelle"*
- *"Alexa, sag ulmer spatzenbus, Werkstatt heißt auch Arbeit"*
- *"Alexa, sag ulmer spatzenbus, welche Orte kennst du"*
- *"Alexa, sag ulmer spatzenbus, lösche alle meine Daten"*

## Project Structure

- `lambda/` - Alexa-hosted Lambda handler (`index.js`, `efa.js`, `places.js`, `speech.js`, `store.js`, `stops.json`)
- `skill-package/` - Skill manifest (`skill.json`) and German interaction model (`interactionModels/custom/de-DE.json`)
- `scripts/build-model.js` - Builds `lambda/stops.json` (SWU + EFA-BW) and `de-DE.json`
- `test/local-test.js` - Local and live tests (EFA-BW, error cases, voice dialogs)
- `assets/icons/` - Skill icon (`icon.svg`) and PNG export preview (`preview.html`)
- `PRIVACY.md` - German privacy policy (Datenschutzerklärung) for Alexa Skill Store users
- `REQUIREMENTS.md` - Detailed functional and non-functional requirements

## Development & Testing

```bash
cd lambda
npm install
cd ..

# Run all tests (including live EFA-BW queries)
node test/local-test.js

# Run offline tests only
node test/local-test.js --offline

# Rebuild interaction model from existing stops.json
node scripts/build-model.js

# Refresh stop list from SWU + EFA-BW
node scripts/build-model.js --refresh-stops
```

## Data Sources & License

- **Timetable data:** NVBW / MobiData BW (EFA-BW), [Datenlizenz Deutschland - Namensnennung 2.0](https://www.govdata.de/dl-de/by-2-0).
- **Stop list:** SWU Mobility API, CC-0.
- **Source code:** [PolyForm Noncommercial License 1.0.0](LICENSE) - free for any noncommercial use, modification, and redistribution; commercial use is not permitted.
