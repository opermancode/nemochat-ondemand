/**
 * Lambda: nemochat-login-spawn
 *
 * POST /login
 * Body: { username, password }
 *
 * 1. Verifies credentials against DynamoDB.
 * 2. Launches a new ECS Fargate task.
 * 3. Returns taskArn so the frontend can poll /status.
 */

const { DynamoDBClient, GetItemCommand } = require('@aws-sdk/client-dynamodb');
const { ECSClient, RunTaskCommand }       = require('@aws-sdk/client-ecs');
const bcrypt = require('bcryptjs');

const dynamo = new DynamoDBClient({ region: process.env.AWS_REGION || 'ap-south-1' });
const ecs    = new ECSClient({ region: process.env.AWS_REGION || 'ap-south-1' });

const TABLE      = process.env.DYNAMO_TABLE    || 'nemochat-users';
const CLUSTER    = process.env.ECS_CLUSTER     || 'nemochat-cluster';
const TASK_DEF   = process.env.ECS_TASK_DEF    || 'nemochat-task';
const SUBNET_ID  = process.env.SUBNET_ID;        // required — set in Lambda env vars
const SG_ID      = process.env.SG_ID;            // required — set in Lambda env vars

exports.handler = async (event) => {
    let body;
    try {
        body = JSON.parse(event.body || '{}');
    } catch {
        return resp(400, { error: 'Invalid JSON body' });
    }

    const { username, password } = body;
    if (!username || !password) {
        return resp(400, { error: 'Username and password are required' });
    }

    // ── 1. Fetch user from DynamoDB ───────────────────────────────────────────
    let user;
    try {
        const result = await dynamo.send(new GetItemCommand({
            TableName: TABLE,
            Key: { username: { S: username } }
        }));
        user = result.Item;
    } catch (err) {
        console.error('DynamoDB error:', err);
        return resp(500, { error: 'Login failed — please try again' });
    }

    if (!user) {
        return resp(401, { error: 'Invalid username or password' });
    }

    // ── 2. Verify password ────────────────────────────────────────────────────
    const match = await bcrypt.compare(password, user.password_hash.S);
    if (!match) {
        return resp(401, { error: 'Invalid username or password' });
    }

    // ── 3. Launch ECS Fargate task ────────────────────────────────────────────
    if (!SUBNET_ID || !SG_ID) {
        console.error('SUBNET_ID or SG_ID env vars not set');
        return resp(500, { error: 'Server configuration error' });
    }

    let taskArn;
    try {
        const run = await ecs.send(new RunTaskCommand({
            cluster:        CLUSTER,
            taskDefinition: TASK_DEF,
            launchType:     'FARGATE',
            networkConfiguration: {
                awsvpcConfiguration: {
                    subnets:        [SUBNET_ID],
                    securityGroups: [SG_ID],
                    assignPublicIp: 'ENABLED'
                }
            },
            overrides: {
                containerOverrides: [{
                    name: 'nemochat',
                    environment: [
                        { name: 'OWNER_USER_ID', value: user.userId.S },
                        { name: 'OWNER_USERNAME', value: username }
                    ]
                }]
            },
            // startedBy lets you identify this task later (max 36 chars)
            startedBy: `u-${user.userId.S.slice(0, 33)}`
        }));

        if (!run.tasks || run.tasks.length === 0) {
            console.error('ECS RunTask returned no tasks. Failures:', JSON.stringify(run.failures));
            return resp(500, { error: 'Could not start chat session — please try again' });
        }

        taskArn = run.tasks[0].taskArn;
    } catch (err) {
        console.error('ECS RunTask error:', err);
        return resp(500, { error: 'Could not start chat session — please try again' });
    }

    return resp(200, {
        success:  true,
        userId:   user.userId.S,
        username: username,
        taskArn:  taskArn
        // frontend polls GET /status?task=<taskArn> until RUNNING + IP assigned
    });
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
