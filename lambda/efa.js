/* *
 * Verbindungsabfragen bei EFA-BW (NVBW / MobiData BW), ohne API-Key.
 * Doku: https://mobidata-bw.de (EFA-JSON-API). Zeiten kommen in UTC und werden als Date-Objekte geliefert.
 * */
const https = require('https');
const zlib = require('zlib');

const TRIP_URL = 'https://www.efa-bw.de/mobidata-bw/XML_TRIP_REQUEST2';
const TIMEOUT_MS = 5000;
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const USER_AGENT = 'Ulmer-Fahrplan-Alexa-Skill/3.0';
const TIME_ZONE = 'Europe/Berlin';
// EFA liefert manchmal Fahrten kurz vor der angefragten Zeit; ein paar mehr anfragen und danach filtern
const EXTRA_TRIPS = 3;

class EfaError extends Error {
    constructor(message, retryable = false) {
        super(message);
        this.name = 'EfaError';
        this.retryable = retryable;
    }
}

// gzip spart rund 75 % der Antwortgröße und damit die meiste Zeit
function httpGetJson(url) {
    return new Promise((resolve, reject) => {
        let timedOut = false;
        let settled = false;
        const finish = (fn, value) => {
            if (!settled) {
                settled = true;
                fn(value);
            }
        };
        const headers = { Accept: 'application/json', 'Accept-Encoding': 'gzip', 'User-Agent': USER_AGENT };
        const req = https.get(url, { headers }, (res) => {
            const gzipped = res.headers && res.headers['content-encoding'] === 'gzip';
            const stream = gzipped ? res.pipe(zlib.createGunzip()) : res;
            let data = '';
            let bytes = 0;
            stream.setEncoding('utf8');
            stream.on('error', (e) => {
                if (typeof res.resume === 'function') {
                    res.resume();
                }
                finish(reject, new EfaError(`Entpacken fehlgeschlagen: ${e.message}`));
            });
            stream.on('data', (chunk) => {
                bytes += Buffer.byteLength(chunk, 'utf8');
                if (bytes > MAX_RESPONSE_BYTES) {
                    req.destroy();
                    finish(reject, new EfaError('Antwort zu groß'));
                    return;
                }
                data += chunk;
            });
            stream.on('end', () => {
                if (res.statusCode !== 200) {
                    finish(reject, new EfaError(`HTTP ${res.statusCode}: ${data.slice(0, 200)}`));
                    return;
                }
                try {
                    finish(resolve, JSON.parse(data));
                } catch (e) {
                    finish(reject, new EfaError(`Ungültiges JSON: ${e.message}`));
                }
            });
        });
        req.setTimeout(TIMEOUT_MS, () => {
            timedOut = true;
            req.destroy(new Error(`Timeout nach ${TIMEOUT_MS} ms`));
        });
        // Verbindungsabbrüche (z. B. "socket hang up") dürfen einmal wiederholt werden, Timeouts nicht
        req.on('error', (e) => finish(reject, new EfaError(e.message, !timedOut)));
    });
}

async function httpGetJsonWithRetry(url) {
    try {
        return await httpGetJson(url);
    } catch (error) {
        if (!error.retryable) {
            throw error;
        }
        console.log(`EFA-Anfrage wird wiederholt: ${error.message}`);
        return httpGetJson(url);
    }
}

// Datum und Uhrzeit in Berliner Ortszeit im EFA-Format (YYYYMMDD, HHMM)
function berlinDateTime(date) {
    const parts = new Intl.DateTimeFormat('de-DE', {
        timeZone: TIME_ZONE, year: 'numeric', month: '2-digit', day: '2-digit',
        hour: '2-digit', minute: '2-digit', hourCycle: 'h23'
    }).formatToParts(date);
    const get = (type) => parts.find((p) => p.type === type).value;
    return { date: get('year') + get('month') + get('day'), time: get('hour') + get('minute') };
}

function toDate(value) {
    return value ? new Date(value) : null;
}

// Produktklassen laut EFA: 0-3 Bahn, 4 Straßenbahn, 5-7 und 10 Bus, ab 97 Fußweg
function legMode(transportation) {
    const productClass = transportation && transportation.product ? transportation.product.class : 100;
    if (productClass >= 97) {
        return 'walk';
    }
    if (productClass === 4) {
        return 'tram';
    }
    return productClass <= 3 ? 'train' : 'bus';
}

// Haltestellenname ohne Ort und ohne Steig ("Ehinger Tor" statt "Ulm Ehinger Tor" / "Bstg. C")
function stopName(point) {
    return (point.parent && point.parent.disassembledName) || point.disassembledName || point.name || '';
}

function stopId(point) {
    return point.type === 'platform' && point.parent ? point.parent.id : point.id;
}

function parseLeg(leg) {
    const t = leg.transportation || {};
    const origin = leg.origin || {};
    const destination = leg.destination || {};
    const departurePlanned = toDate(origin.departureTimePlanned);
    const departure = toDate(origin.departureTimeEstimated) || departurePlanned;
    const arrival = toDate(destination.arrivalTimeEstimated) || toDate(destination.arrivalTimePlanned);
    return {
        mode: legMode(t),
        line: t.disassembledName || t.number || '',
        direction: (t.destination && t.destination.name) || '',
        from: stopName(origin),
        fromId: stopId(origin),
        to: stopName(destination),
        platform: (origin.properties && origin.properties.platform) || '',
        departure,
        delayMinutes: departure && departurePlanned ? Math.round((departure - departurePlanned) / 60000) : 0,
        arrival,
        durationMinutes: Math.round((leg.duration || 0) / 60)
    };
}

function parseJourney(journey) {
    const legs = Array.isArray(journey.legs) ? journey.legs.map(parseLeg) : [];
    const rides = legs.filter((l) => l.mode !== 'walk');
    const first = legs.find((l) => l.departure);
    const last = legs.slice().reverse().find((l) => l.arrival);
    return {
        legs,
        rides,
        departure: first ? first.departure : null,
        arrival: last ? last.arrival : null,
        changes: Math.max(rides.length - 1, 0)
    };
}

// Gleiche erste Fahrt (Linie + Abfahrt) nur einmal: die mit der frühesten Ankunft, dann wenigsten Umstiegen
function dedupe(journeys) {
    const best = new Map();
    for (const j of journeys) {
        const ride = j.rides[0];
        const key = ride ? `${ride.line}|${ride.departure.toISOString()}` : `walk|${j.departure}`;
        const current = best.get(key);
        if (!current || j.arrival < current.arrival || (+j.arrival === +current.arrival && j.changes < current.changes)) {
            best.set(key, j);
        }
    }
    return [...best.values()];
}

/**
 * Die nächsten `count` Verbindungen von Haltestelle `fromId` nach `toId`, die frühestens zu `departAt` starten.
 * Leeres Array, wenn EFA keine Verbindung findet; EfaError bei technischen Fehlern.
 */
async function findJourneys(fromId, toId, departAt, count) {
    const { date, time } = berlinDateTime(departAt);
    const params = new URLSearchParams({
        outputFormat: 'rapidJSON',
        type_origin: 'stop',
        name_origin: fromId,
        type_destination: 'stop',
        name_destination: toId,
        itdDate: date,
        itdTime: time,
        itdTripDateTimeDepArr: 'dep',
        calcNumberOfTrips: String(count + EXTRA_TRIPS),
        useRealtime: '1',
        // keine Koordinaten und Wegbeschreibungen: Antwort ca. 9 statt 35 KB pro Fahrt
        genC: '0',
        genP: '0',
        coordOutputDistance: '0'
    });
    const json = await httpGetJsonWithRetry(`${TRIP_URL}?${params}`);
    if (!json || typeof json !== 'object') {
        throw new EfaError('Leere Antwort');
    }
    if (!Array.isArray(json.journeys)) {
        // z. B. "keine Verbindung gefunden" - steht in systemMessages
        console.log('EFA ohne Verbindungen:', JSON.stringify(json.systemMessages || []).slice(0, 300));
        return [];
    }
    const journeys = json.journeys
        .map(parseJourney)
        .filter((j) => j.departure && j.arrival && j.departure >= departAt);
    return dedupe(journeys)
        .sort((a, b) => a.departure - b.departure || a.arrival - b.arrival)
        .slice(0, count);
}

module.exports = { findJourneys, EfaError, berlinDateTime, TIME_ZONE };
