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
        if (!tableName) {
            throw new Error('DYNAMODB_PERSISTENCE_TABLE_NAME fehlt');
        }
        this.tableName = tableName;
        // Node 16 (Alexa-hosted) liefert AWS SDK v2 mit; ab Node 18 ist stattdessen AWS SDK v3 vorinstalliert.
        // Erst hier laden, damit lokale Tests ohne AWS SDK auskommen.
        try {
            const AWS = require('aws-sdk');
            const client = new AWS.DynamoDB.DocumentClient({ region });
            this.ops = {
                get: (params) => client.get(params).promise(),
                put: (params) => client.put(params).promise(),
                delete: (params) => client.delete(params).promise()
            };
        } catch (v2Error) {
            const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
            const { DynamoDBDocumentClient, GetCommand, PutCommand, DeleteCommand } = require('@aws-sdk/lib-dynamodb');
            const client = DynamoDBDocumentClient.from(new DynamoDBClient({ region }));
            this.ops = {
                get: (params) => client.send(new GetCommand(params)),
                put: (params) => client.send(new PutCommand(params)),
                delete: (params) => client.send(new DeleteCommand(params))
            };
        }
    }

    async getAttributes(requestEnvelope) {
        const result = await this.ops.get({
            TableName: this.tableName, Key: { id: userId(requestEnvelope) }
        });
        return (result.Item && result.Item.attributes) || {};
    }

    async saveAttributes(requestEnvelope, attributes) {
        await this.ops.put({
            TableName: this.tableName, Item: { id: userId(requestEnvelope), attributes }
        });
    }

    async deleteAttributes(requestEnvelope) {
        await this.ops.delete({
            TableName: this.tableName, Key: { id: userId(requestEnvelope) }
        });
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
