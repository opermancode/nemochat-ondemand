/**
 * Lambda: nemochat-status
 *
 * GET /status?task=<taskArn>
 *
 * Describes the ECS task and returns:
 *   { status: 'PENDING' | 'STARTING' | 'RUNNING', containerUrl? }
 *
 * containerUrl is only present when status === 'RUNNING' and the
 * public IP has been assigned to the task's ENI.
 *
 * The frontend polls this every 2 s after login until RUNNING.
 */

const { ECSClient, DescribeTasksCommand }                    = require('@aws-sdk/client-ecs');
const { EC2Client, DescribeNetworkInterfacesCommand }        = require('@aws-sdk/client-ec2');

const ecs = new ECSClient({ region: process.env.AWS_REGION || 'ap-south-1' });
const ec2 = new EC2Client({ region: process.env.AWS_REGION || 'ap-south-1' });

const CLUSTER     = process.env.ECS_CLUSTER || 'nemochat-cluster';
const CHAT_PORT   = process.env.CHAT_PORT   || '3000';

exports.handler = async (event) => {
    const taskArn = event.queryStringParameters?.task;

    if (!taskArn) {
        return resp(400, { error: 'Missing task query parameter' });
    }

    // ── 1. Describe the task ──────────────────────────────────────────────────
    let task;
    try {
        const result = await ecs.send(new DescribeTasksCommand({
            cluster: CLUSTER,
            tasks:   [taskArn]
        }));
        task = result.tasks?.[0];
    } catch (err) {
        console.error('DescribeTasks error:', err);
        return resp(500, { error: 'Failed to describe task' });
    }

    if (!task) {
        return resp(404, { error: 'Task not found' });
    }

    const lastStatus = task.lastStatus;   // PROVISIONING | PENDING | RUNNING | STOPPED

    if (lastStatus === 'STOPPED') {
        return resp(200, { status: 'STOPPED', reason: task.stoppedReason || 'unknown' });
    }

    if (lastStatus !== 'RUNNING') {
        return resp(200, { status: lastStatus || 'PENDING' });
    }

    // ── 2. Task is RUNNING — get the public IP from the ENI ──────────────────
    const eniId = task.attachments
        ?.find(a => a.type === 'ElasticNetworkInterface')
        ?.details
        ?.find(d => d.name === 'networkInterfaceId')
        ?.value;

    if (!eniId) {
        // ENI details sometimes lag a second or two after RUNNING
        return resp(200, { status: 'STARTING' });
    }

    let publicIp;
    try {
        const eni = await ec2.send(new DescribeNetworkInterfacesCommand({
            NetworkInterfaceIds: [eniId]
        }));
        publicIp = eni.NetworkInterfaces?.[0]?.Association?.PublicIp;
    } catch (err) {
        console.error('DescribeNetworkInterfaces error:', err);
        return resp(500, { error: 'Failed to get container IP' });
    }

    if (!publicIp) {
        return resp(200, { status: 'STARTING' });
    }

    return resp(200, {
        status:       'RUNNING',
        containerUrl: `http://${publicIp}:${CHAT_PORT}`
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
