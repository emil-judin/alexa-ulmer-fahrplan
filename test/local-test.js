/* *
 * Lokaler Test: ruft den Skill-Handler mit nachgebauten Request-Envelopes auf.
 *
 *   cd lambda && npm install      (einmalig)
 *   node test/local-test.js       (aus dem Projektordner)
 *
 * Teil 1 nutzt die echte SWU-API, Teil 2 simuliert API-Fehler, indem https.get ersetzt wird.
 * */
const https = require('https');
const { EventEmitter } = require('events');
const { handler } = require('../lambda/index.js');

function buildEnvelope(request) {
    const application = { applicationId: 'amzn1.ask.skill.local-test' };
    const user = { userId: 'amzn1.ask.account.local-test' };
    return {
        version: '1.0',
        session: { new: true, sessionId: 'amzn1.echo-api.session.local-test', application, user },
        context: {
            System: {
                application,
                user,
                device: { deviceId: 'local-test-device', supportedInterfaces: {} },
                apiEndpoint: 'https://api.eu.amazonalexa.com'
            }
        },
        request: {
            requestId: `amzn1.echo-api.request.${Date.now()}`,
            timestamp: new Date().toISOString(),
            locale: 'de-DE',
            ...request
        }
    };
}

function intent(name) {
    return buildEnvelope({ type: 'IntentRequest', intent: { name, confirmationStatus: 'NONE', slots: {} } });
}

function invoke(envelope) {
    return new Promise((resolve, reject) => {
        handler(envelope, {}, (err, result) => (err ? reject(err) : resolve(result)));
    });
}

async function run(label, envelope) {
    const result = await invoke(envelope);
    const { outputSpeech, reprompt, shouldEndSession } = result.response;
    console.log(`\n▶ ${label}`);
    console.log(`  Alexa: ${outputSpeech ? outputSpeech.ssml : '(keine Ausgabe)'}`);
    if (reprompt) {
        console.log(`  Reprompt: ${reprompt.outputSpeech.ssml}`);
    }
    console.log(`  shouldEndSession: ${shouldEndSession}`);
}

// Ersetzt https.get für einen Aufruf durch eine simulierte Antwort.
function mockHttpsGet({ statusCode = 200, body = '', networkError = null }) {
    const original = https.get;
    https.get = (url, options, callback) => {
        const req = new EventEmitter();
        req.setTimeout = () => req;
        req.destroy = (e) => req.emit('error', e);
        process.nextTick(() => {
            if (networkError) {
                req.emit('error', new Error(networkError));
                return;
            }
            const res = new EventEmitter();
            res.statusCode = statusCode;
            res.setEncoding = () => {};
            callback(res);
            res.emit('data', body);
            res.emit('end');
        });
        return req;
    };
    return () => { https.get = original; };
}

async function runMocked(label, mock) {
    const restore = mockHttpsGet(mock);
    try {
        await run(`[simuliert] ${label}`, intent('NextCityBusIntent'));
    } finally {
        restore();
    }
}

(async () => {
    console.log('=== Live gegen api.swu.de ===');
    await run('LaunchRequest', buildEnvelope({ type: 'LaunchRequest' }));
    await run('NextCityBusIntent', intent('NextCityBusIntent'));
    await run('NextCityBusesIntent', intent('NextCityBusesIntent'));
    await run('AMAZON.HelpIntent', intent('AMAZON.HelpIntent'));
    await run('AMAZON.FallbackIntent', intent('AMAZON.FallbackIntent'));
    await run('AMAZON.StopIntent', intent('AMAZON.StopIntent'));

    console.log('\n=== Fehlerfälle ===');
    await runMocked('HTTP 503', { statusCode: 503, body: 'Service Unavailable' });
    await runMocked('Netzwerkfehler', { networkError: 'getaddrinfo ENOTFOUND api.swu.de' });
    await runMocked('Kaputtes JSON', { body: '<html>' });
    await runMocked('State: no Stop found', {
        body: JSON.stringify({ StopPassage: { State: 'no Stop found' } })
    });
    await runMocked('Keine Abfahrten', {
        body: JSON.stringify({ StopPassage: { State: 'ok', DepartureData: [] } })
    });
    await runMocked('Verspätung + Abkürzungen', {
        body: JSON.stringify({
            StopPassage: {
                State: 'ok',
                DepartureData: [
                    { StopPointCode: 'de:08421:1058:0:2', RouteName: '4', Status: 3, DepartureDirectionText: 'Wiblingen',
                        DepartureTimeScheduled: '2026-10-31T07:17:00+01:00', DepartureTimeActual: '2026-10-31T07:17:40+01:00',
                        DepartureCountdown: -5, DepartureDeviation: 40 },
                    { StopPointCode: 'de:08421:1058:0:1', RouteName: '4', Status: 1, DepartureDirectionText: 'Böf. Süd ü. Eichberg',
                        DepartureTimeScheduled: '2026-10-31T07:38:00+01:00', DepartureTimeActual: '2026-10-31T07:38:00+01:00',
                        DepartureCountdown: 1200, DepartureDeviation: 0 },
                    { StopPointCode: 'de:08421:1058:0:2', RouteName: '15', Status: 1, DepartureDirectionText: 'Hbf & Kuhberg',
                        DepartureTimeScheduled: '2026-10-31T23:45:00+01:00', DepartureTimeActual: '2026-10-31T23:49:10+01:00',
                        DepartureCountdown: 75, DepartureDeviation: 250 }
                ]
            }
        })
    });
})().catch((err) => {
    console.error('Test fehlgeschlagen:', err);
    process.exit(1);
});
