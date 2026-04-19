/**
 * Lambda: nemochat-register
 *
 * POST /register
 * Body: { username, email, password, confirmPassword, phone? }
 *
 * Writes a new user to DynamoDB.
 * Uses bcryptjs to hash the password before storage.
 */

const { DynamoDBClient, PutItemCommand, GetItemCommand } = require('@aws-sdk/client-dynamodb');
const bcrypt = require('bcryptjs');
const { v4: uuidv4 } = require('uuid');

const dynamo = new DynamoDBClient({ region: process.env.AWS_REGION || 'ap-south-1' });
const TABLE  = process.env.DYNAMO_TABLE || 'nemochat-users';

exports.handler = async (event) => {
    let body;
    try {
        body = JSON.parse(event.body || '{}');
    } catch {
        return resp(400, { error: 'Invalid JSON body' });
    }

    const { username, email, password, confirmPassword, phone } = body;

    // ── Validation ────────────────────────────────────────────────────────────
    if (!username || !email || !password || !confirmPassword) {
        return resp(400, { error: 'Please fill all required fields' });
    }
    if (password !== confirmPassword) {
        return resp(400, { error: 'Passwords do not match' });
    }
    if (username.length < 3 || username.length > 30) {
        return resp(400, { error: 'Username must be 3–30 characters' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return resp(400, { error: 'Invalid email address' });
    }
    if (password.length < 6) {
        return resp(400, { error: 'Password must be at least 6 characters' });
    }

    // ── Duplicate username check ──────────────────────────────────────────────
    try {
        const existing = await dynamo.send(new GetItemCommand({
            TableName: TABLE,
            Key: { username: { S: username } }
        }));
        if (existing.Item) {
            return resp(400, { error: 'Username is already taken' });
        }
    } catch (err) {
        console.error('DynamoDB GetItem error:', err);
        return resp(500, { error: 'Registration failed — please try again' });
    }

    // ── Write new user ────────────────────────────────────────────────────────
    try {
        const hash = await bcrypt.hash(password, 10);
        await dynamo.send(new PutItemCommand({
            TableName: TABLE,
            // ConditionExpression prevents race-condition duplicates
            ConditionExpression: 'attribute_not_exists(username)',
            Item: {
                username:      { S: username },
                email:         { S: email },
                password_hash: { S: hash },
                phone:         { S: phone || '' },
                userId:        { S: uuidv4() },
                created_at:    { S: new Date().toISOString() }
            }
        }));
        return resp(200, { success: true });
    } catch (err) {
        if (err.name === 'ConditionalCheckFailedException') {
            return resp(400, { error: 'Username is already taken' });
        }
        console.error('DynamoDB PutItem error:', err);
        return resp(500, { error: 'Registration failed — please try again' });
    }
};

// ── Helper ────────────────────────────────────────────────────────────────────
function resp(statusCode, body) {
    return {
        statusCode,
        headers: {
            'Content-Type': 'application/json',
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Headers': 'Content-Type'
        },
        body: JSON.stringify(body)
    };
}
