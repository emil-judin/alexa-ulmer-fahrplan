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
        // Erst hier laden, damit Tests ohne AWS-SDK-Initialisierung auskommen
        const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
        const { DynamoDBDocumentClient, GetCommand, PutCommand, DeleteCommand } = require('@aws-sdk/lib-dynamodb');
        this.tableName = tableName;
        this.client = DynamoDBDocumentClient.from(new DynamoDBClient({ region }), {
            marshallOptions: { removeUndefinedValues: true }
        });
        this.commands = { GetCommand, PutCommand, DeleteCommand };
    }

    async getAttributes(requestEnvelope) {
        const result = await this.client.send(new this.commands.GetCommand({
            TableName: this.tableName, Key: { id: userId(requestEnvelope) }
        }));
        return (result.Item && result.Item.attributes) || {};
    }

    async saveAttributes(requestEnvelope, attributes) {
        await this.client.send(new this.commands.PutCommand({
            TableName: this.tableName, Item: { id: userId(requestEnvelope), attributes }
        }));
    }

    async deleteAttributes(requestEnvelope) {
        await this.client.send(new this.commands.DeleteCommand({
            TableName: this.tableName, Key: { id: userId(requestEnvelope) }
        }));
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
