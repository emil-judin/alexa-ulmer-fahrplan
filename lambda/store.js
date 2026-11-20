/* *
 * Persistence-Adapter für das Nutzerprofil (Schlüssel: Alexa userId).
 * - DynamoDbStore: die Tabelle, die Alexa-hosted Skills mitbringen (Umgebungsvariablen
 *   DYNAMODB_PERSISTENCE_TABLE_NAME / DYNAMODB_PERSISTENCE_REGION), Schema wie beim
 *   offiziellen ask-sdk-dynamodb-persistence-adapter: { id, attributes }.
 * - MemoryStore: für lokale Tests.
 * */
function userId(requestEnvelope) {
    return requestEnvelope.context.System.user.userId;
}

class DynamoDbStore {
    constructor({ tableName, region }) {
        // AWS SDK v2 ist in der Lambda-Laufzeit nodejs16.x vorinstalliert (Alexa-hosted).
        // SDK v3 läuft dort nicht (braucht crypto.getRandomValues, ab Node 17).
        // Erst hier laden, damit lokale Tests ohne AWS SDK auskommen.
        const AWS = require('aws-sdk');
        this.tableName = tableName;
        this.client = new AWS.DynamoDB.DocumentClient({ region });
    }

    async getAttributes(requestEnvelope) {
        const result = await this.client.get({
            TableName: this.tableName, Key: { id: userId(requestEnvelope) }
        }).promise();
        return (result.Item && result.Item.attributes) || {};
    }

    async saveAttributes(requestEnvelope, attributes) {
        await this.client.put({
            TableName: this.tableName, Item: { id: userId(requestEnvelope), attributes }
        }).promise();
    }

    async deleteAttributes(requestEnvelope) {
        await this.client.delete({
            TableName: this.tableName, Key: { id: userId(requestEnvelope) }
        }).promise();
    }
}

class MemoryStore {
    constructor(initial = {}) {
        this.data = JSON.parse(JSON.stringify(initial));
    }

    async getAttributes(requestEnvelope) {
        return JSON.parse(JSON.stringify(this.data[userId(requestEnvelope)] || {}));
    }

    async saveAttributes(requestEnvelope, attributes) {
        this.data[userId(requestEnvelope)] = JSON.parse(JSON.stringify(attributes));
    }

    async deleteAttributes(requestEnvelope) {
        delete this.data[userId(requestEnvelope)];
    }
}

module.exports = { DynamoDbStore, MemoryStore };
