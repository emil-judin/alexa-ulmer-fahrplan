/* *
 * Daily contract check for upstream APIs used by Ulmer Fahrplan:
 *   1. SWU Mobility API (stop list BaseData schema)
 *   2. EFA-BW Stopfinder API (stop resolution)
 *   3. EFA-BW Trip API via lambda/efa.js (journey parsing)
 *
 * Exits with code 0 if all checks pass, 1 on any breaking API change.
 * */
const https = require('https');
const { findJourneys } = require('../lambda/efa');

const SWU_STOPS_URL = 'https://api.swu.de/mobility/v1/stop/attributes/BaseData';
const EFA_STOPFINDER_URL = 'https://www.efa-bw.de/mobidata-bw/XML_STOPFINDER_REQUEST?outputFormat=rapidJSON&type_sf=stop&name_sf=de%3A08421%3A1058';
const OSTPLATZ = 'de:08421:1058';
const RATHAUS_ULM = 'de:08421:1002';

function getJson(url) {
    return new Promise((resolve, reject) => {
        const req = https.get(url, { headers: { Accept: 'application/json' } }, (res) => {
            let data = '';
            res.setEncoding('utf8');
            res.on('data', (chunk) => { data += chunk; });
            res.on('end', () => {
                if (res.statusCode !== 200) {
                    reject(new Error(`HTTP ${res.statusCode} for ${url}`));
                    return;
                }
                try {
                    resolve(JSON.parse(data));
                } catch (err) {
                    reject(new Error(`Invalid JSON from ${url}: ${err.message}`));
                }
            });
        });
        req.setTimeout(10000, () => req.destroy(new Error(`Timeout for ${url}`)));
        req.on('error', reject);
    });
}

function assert(condition, message) {
    if (!condition) {
        throw new Error(message);
    }
}

async function checkSwuApi() {
    const json = await getJson(SWU_STOPS_URL);
    const stops = json && json.StopAttributes && json.StopAttributes.StopData;
    assert(Array.isArray(stops), 'SWU API schema changed: StopAttributes.StopData is not an array');
    assert(stops.length >= 250, `SWU API returned unexpectedly few stops: ${stops.length}`);
    const sample = stops[0];
    assert(sample && sample.StopNumber !== undefined && typeof sample.StopName === 'string',
        `SWU API stop fields changed: ${JSON.stringify(sample)}`);
    console.log(`OK SWU Mobility API: ${stops.length} stops`);
}

async function checkEfaStopfinder() {
    const json = await getJson(EFA_STOPFINDER_URL);
    const locations = json && json.locations;
    assert(Array.isArray(locations), 'EFA-BW Stopfinder schema changed: locations is not an array');
    const match = locations.find((l) => l.type === 'stop' && l.id === OSTPLATZ);
    assert(Boolean(match), `EFA-BW Stopfinder did not return ${OSTPLATZ}`);
    console.log(`OK EFA-BW Stopfinder: ${match.name || match.disassembledName}`);
}

async function checkEfaTripApi() {
    const journeys = await findJourneys(OSTPLATZ, RATHAUS_ULM, new Date(), 2);
    assert(Array.isArray(journeys) && journeys.length >= 1,
        'EFA-BW Trip API returned no journeys from Ostplatz to Rathaus Ulm');
    const first = journeys[0];
    assert(first.departure instanceof Date && first.arrival instanceof Date,
        'EFA-BW parsed journey missing departure/arrival Date');
    assert(Array.isArray(first.legs) && first.legs.length >= 1,
        'EFA-BW parsed journey missing legs');
    console.log(`OK EFA-BW Trip API: ${journeys.length} journey(s), next departure ${first.departure.toISOString()}`);
}

(async () => {
    await checkSwuApi();
    await checkEfaStopfinder();
    await checkEfaTripApi();
    console.log('All upstream API contract checks passed.');
})().catch((err) => {
    console.error(`API CHECK FAILED: ${err.message}`);
    process.exit(1);
});
