# Datenschutzerklärung - Ulmer Spatzenbus (Alexa Skill)

Stand: November 2026

## 1. Welche Daten werden gespeichert?

Der Alexa-Skill **Ulmer Spatzenbus** speichert ausschließlich die Einstellungen, die du selbst per Sprache angibst, um dir passende Bus- und Straßenbahnverbindungen nennen zu können:

- deine gewählte **Haltestelle zu Hause** (Haltestellen-ID, Name, Ort),
- deinen **Fußweg in Minuten**,
- deine gespeicherten **Orte** (z. B. *Arbeit*, *Uni*) mit Zielhaltestelle und optionalen **Spitznamen**.

Die Speicherung erfolgt pseudonymisiert unter deiner von Amazon bereitgestellten Skill-spezifischen `userId` in der zugehörigen AWS-DynamoDB-Tabelle des Alexa-Hosted-Skills. Es werden **keine** Namen, E-Mail-Adressen, Wohnadressen, GPS-Standorte oder Sprachaufnahmen gespeichert.

## 2. Weitergabe an Dritte / Fahrplanabfragen

Für Verbindungsabfragen sendet der Skill ausschließlich die Start- und Ziel-Haltestellen-IDs sowie die gewünschte Abfahrtszeit an die öffentliche Fahrplanauskunft **EFA-BW** (NVBW / MobiData BW, `https://www.efa-bw.de/mobidata-bw/`). Dabei werden keine personenbezogenen Daten oder Nutzerkennungen übermittelt.

Es erfolgt keine Weitergabe zu Werbe-, Tracking- oder Analysezwecken.

## 3. Speicherdauer und Löschung

Deine Einstellungen bleiben gespeichert, bis du sie änderst oder löschst. Du kannst jederzeit alle gespeicherten Daten sofort per Sprache löschen:

> *„Alexa, sag ulmer spatzenbus, lösche alle meine Daten.“*

Nach deiner Bestätigung mit *„Ja“* wird dein kompletter Eintrag unwiderruflich aus der Datenbank entfernt.

## 4. Amazon Alexa

Die Spracherkennung und Verarbeitung deiner Sprachbefehle erfolgt durch Amazon Alexa gemäß den Datenschutzhinweisen von Amazon.
