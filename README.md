# ondemand-nemochat

> **Zero always-on servers.** `index.html` lives in S3. The backend only exists while someone is actively chatting — spawned on login, self-destructs after 15 minutes of silence.

---

## Table of Contents

1. [Architecture](#architecture)
2. [Repo Structure](#repo-structure)
3. [What Changed from the Original App](#what-changed)
4. [Prerequisites](#prerequisites)
5. [Quick Deploy (automated script)](#quick-deploy)
6. [Manual Deploy — Step by Step](#manual-deploy)
   - [Step 1 — S3 Static Hosting](#step-1--s3-static-hosting)
   - [Step 2 — DynamoDB](#step-2--dynamodb)
   - [Step 3 — IAM Roles](#step-3--iam-roles)
   - [Step 4 — Security Group](#step-4--security-group)
   - [Step 5 — ECR + Docker Build](#step-5--ecr--docker-build)
   - [Step 6 — ECS Cluster + Task Definition](#step-6--ecs-cluster--task-definition)
   - [Step 7 — Lambda Functions](#step-7--lambda-functions)
   - [Step 8 — API Gateway](#step-8--api-gateway)
   - [Step 9 — Wire index.html to API URL](#step-9--wire-indexhtml-to-api-url)
7. [How Idle Shutdown Works](#how-idle-shutdown-works)
8. [Cost Estimate](#cost-estimate)
9. [Troubleshooting](#troubleshooting)

---

## Architecture

```
User's Browser
  │
  ├─ GET index.html ─────────────────────► S3 Bucket (public static website)
  │                                            (always available, no server)
  │
  ├─ POST /register ──────────────────────► API Gateway
  │                                            └─► Lambda: nemochat-register
  │                                                    └─► DynamoDB (write user)
  │
  ├─ POST /login ─────────────────────────► API Gateway
  │                                            └─► Lambda: nemochat-login-spawn
  │                                                    ├─► DynamoDB (verify pw)
  │                                                    └─► ECS RunTask ──► Fargate
  │
  ├─ GET /status?task=ARN ────────────────► API Gateway
  │   (polls every 2s until RUNNING)           └─► Lambda: nemochat-status
  │                                                    └─► EC2 DescribeENI (get IP)
  │
  └─ WebSocket + HTTP ────────────────────► Fargate Task (port 3000)
       (chat.html + Socket.IO)                   ├─ serves chat.html
                                                 ├─ Socket.IO relay (in-memory)
                                                 └─ Idle watchdog → self-stops
                                                    after 15 min of no activity
```

### Request lifecycle after login

```
1. Browser → POST /login → Lambda
2. Lambda verifies pw in DynamoDB ✓
3. Lambda calls ECS RunTask → returns taskArn immediately
4. Browser polls GET /status?task=ARN every 2 seconds
5. Fargate pulls image from ECR, starts container (~20-40s)
6. Status Lambda detects RUNNING + returns public IP
7. Browser stores containerUrl in localStorage
8. Browser navigates to http://<container-ip>:3000/chat.html
9. chat.html connects Socket.IO to the container
10. Chat is live — messages never leave the container
11. 15 min no messages → container calls ECS StopTask on itself
12. Fargate billing stops within seconds
```

---

## Repo Structure

```
ondemand-nemochat/
│
├── frontend/
│   └── index.html              # Login + Register page — deployed to S3
│                               # (patched to call API Gateway, not relative /api/)
│
├── backend/
│   ├── server.js               # Express + Socket.IO relay + idle watchdog
│   ├── package.json
│   ├── Dockerfile
│   └── public/
│       ├── chat.html           # Chat UI — served by the Fargate container
│       └── nemochat.png        # Logo
│
├── lambda/
│   ├── register/
│   │   ├── index.js            # POST /register → DynamoDB PutItem
│   │   └── package.json
│   ├── login-spawn/
│   │   ├── index.js            # POST /login → verify pw → ECS RunTask
│   │   └── package.json
│   └── status/
│       ├── index.js            # GET /status → DescribeTask → get public IP
│       └── package.json
│
├── infra/
│   ├── lambda-policy.json      # IAM policy for Lambda execution role
│   ├── ecs-task-role-policy.json  # IAM policy for ECS task role (self-stop)
│   └── ecs-task-def.json       # ECS Fargate task definition
│
├── deploy.sh                   # One-command full deployment script
└── README.md
```

---

## What Changed

| Original single-server app | This on-demand version |
|----------------------------|------------------------|
| MySQL on same server | DynamoDB (serverless, pay per request) |
| `db.js` MySQL pool | Removed — replaced by AWS SDK calls in Lambda |
| `server.js` handles `/api/register` + `/api/login` | Lambda functions handle those |
| Express always running | Fargate container spawned on login only |
| `index.html` served by Express | S3 static website hosting |
| Friends persisted in MySQL `friends` table | In-memory per container session |
| No auto-shutdown | Container self-stops after 15 min idle |
| Single server = single point of failure | Each user session is an isolated container |

**What did NOT change:**
- `chat.html` UI — untouched (only logout redirect patched)
- Socket.IO events — identical (`send_request`, `accept_chat`, `private_message`)
- `index.html` UI — untouched (only the `submitAuth()` JS function replaced)

---

## Prerequisites

Install these on your local machine before deploying:

```bash
# 1. AWS CLI v2
curl "https://awscli.amazonaws.com/awscli-exe-linux-x86_64.zip" -o awscliv2.zip
unzip awscliv2.zip && sudo ./aws/install
aws --version   # should show aws-cli/2.x.x

# 2. Configure AWS credentials
aws configure
# Enter: Access Key ID, Secret Access Key, Region (ap-south-1), Output (json)

# 3. Docker
sudo apt install docker.io -y
sudo usermod -aG docker $USER   # log out and back in after this

# 4. Node.js 20
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt install -y nodejs

# 5. zip (for Lambda packaging)
sudo apt install zip -y
```

**Verify everything:**
```bash
aws sts get-caller-identity   # should print your Account ID
docker info                   # should show docker running
node -v                       # should show v20.x.x
```

---

## Quick Deploy

Edit the CONFIG section at the top of `deploy.sh`, then run:

```bash
chmod +x deploy.sh
./deploy.sh
```

The script will:
1. Create S3 bucket and upload `index.html`
2. Create DynamoDB table
3. Create all IAM roles and policies
4. Create security group for containers
5. Build Docker image, push to ECR
6. Create ECS cluster and register task definition
7. Package and deploy all 3 Lambda functions
8. Create API Gateway with all routes
9. Patch `index.html` with the real API Gateway URL and re-upload

**Total time: ~5–8 minutes.**

After it finishes, open the S3 URL printed at the end.

---

## Manual Deploy — Step by Step

Use this if you prefer to run each step yourself or if `deploy.sh` fails at a specific step.

Set these shell variables once — all commands below use them:

```bash
export AWS_ACCOUNT_ID="123456789012"        # your 12-digit AWS account ID
export AWS_REGION="ap-south-1"
export VPC_ID="vpc-xxxxxxxxxxxxxxxxx"       # find in AWS Console → VPC
export SUBNET_ID="subnet-xxxxxxxxxxxxxxxxx" # must be a PUBLIC subnet
export S3_BUCKET="nemochat-frontend"        # globally unique name
```

---

### Step 1 — S3 Static Hosting

Create the bucket and enable public website hosting:

```bash
# Create bucket
aws s3 mb s3://${S3_BUCKET} --region ${AWS_REGION}

# Disable block-public-access (required before adding a bucket policy)
aws s3api put-public-access-block \
  --bucket ${S3_BUCKET} \
  --public-access-block-configuration \
    "BlockPublicAcls=false,IgnorePublicAcls=false,BlockPublicPolicy=false,RestrictPublicBuckets=false"

# Add public-read bucket policy
aws s3api put-bucket-policy \
  --bucket ${S3_BUCKET} \
  --policy "{
    \"Version\":\"2012-10-17\",
    \"Statement\":[{
      \"Effect\":\"Allow\",
      \"Principal\":\"*\",
      \"Action\":\"s3:GetObject\",
      \"Resource\":\"arn:aws:s3:::${S3_BUCKET}/*\"
    }]
  }"

# Enable static website hosting
aws s3 website s3://${S3_BUCKET} \
  --index-document index.html \
  --error-document index.html

# Upload files (API_GATEWAY_URL will be filled in Step 9)
aws s3 cp frontend/index.html          s3://${S3_BUCKET}/index.html
aws s3 cp backend/public/nemochat.png  s3://${S3_BUCKET}/nemochat.png
```

**Your S3 URL:** `http://${S3_BUCKET}.s3-website.${AWS_REGION}.amazonaws.com`

---

### Step 2 — DynamoDB

```bash
aws dynamodb create-table \
  --table-name nemochat-users \
  --attribute-definitions AttributeName=username,AttributeType=S \
  --key-schema AttributeName=username,KeyType=HASH \
  --billing-mode PAY_PER_REQUEST \
  --region ${AWS_REGION}
```

Wait for it to become ACTIVE:
```bash
aws dynamodb wait table-exists --table-name nemochat-users --region ${AWS_REGION}
echo "DynamoDB table ready"
```

**Table schema** (items stored per user):

| Attribute | Type | Description |
|-----------|------|-------------|
| `username` | String (PK) | Login username |
| `email` | String | Email address |
| `password_hash` | String | bcrypt hash (cost 10) |
| `phone` | String | Optional phone number |
| `userId` | String | UUID v4 |
| `created_at` | String | ISO 8601 timestamp |

---

### Step 3 — IAM Roles

You need three roles:

**a) Lambda execution role** (used by all 3 Lambda functions):

```bash
# Create role
aws iam create-role \
  --role-name nemochat-lambda-role \
  --assume-role-policy-document '{
    "Version":"2012-10-17",
    "Statement":[{
      "Effect":"Allow",
      "Principal":{"Service":"lambda.amazonaws.com"},
      "Action":"sts:AssumeRole"
    }]
  }'

# Attach policy (edit YOUR_ACCOUNT_ID in the file first)
sed -i "s/YOUR_ACCOUNT_ID/${AWS_ACCOUNT_ID}/g" infra/lambda-policy.json

aws iam put-role-policy \
  --role-name nemochat-lambda-role \
  --policy-name nemochat-lambda-policy \
  --policy-document file://infra/lambda-policy.json
```

**b) ECS task role** (used by the container — allows it to stop itself):

```bash
aws iam create-role \
  --role-name nemochat-ecs-task-role \
  --assume-role-policy-document '{
    "Version":"2012-10-17",
    "Statement":[{
      "Effect":"Allow",
      "Principal":{"Service":"ecs-tasks.amazonaws.com"},
      "Action":"sts:AssumeRole"
    }]
  }'

sed -i "s/YOUR_ACCOUNT_ID/${AWS_ACCOUNT_ID}/g" infra/ecs-task-role-policy.json

aws iam put-role-policy \
  --role-name nemochat-ecs-task-role \
  --policy-name nemochat-ecs-task-policy \
  --policy-document file://infra/ecs-task-role-policy.json
```

**c) ECS task execution role** (lets ECS pull the Docker image and write logs):

```bash
aws iam create-role \
  --role-name ecsTaskExecutionRole \
  --assume-role-policy-document '{
    "Version":"2012-10-17",
    "Statement":[{
      "Effect":"Allow",
      "Principal":{"Service":"ecs-tasks.amazonaws.com"},
      "Action":"sts:AssumeRole"
    }]
  }'

aws iam attach-role-policy \
  --role-name ecsTaskExecutionRole \
  --policy-arn arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy
```

---

### Step 4 — Security Group

This group is attached to every Fargate task. It allows inbound TCP 3000 so browsers can reach the container.

```bash
# Create security group
SG_ID=$(aws ec2 create-security-group \
  --group-name nemochat-task-sg \
  --description "NemoChat container — port 3000" \
  --vpc-id ${VPC_ID} \
  --region ${AWS_REGION} \
  --query 'GroupId' --output text)

echo "Security group: ${SG_ID}"

# Allow inbound TCP 3000 from anywhere
aws ec2 authorize-security-group-ingress \
  --group-id ${SG_ID} \
  --protocol tcp \
  --port 3000 \
  --cidr 0.0.0.0/0 \
  --region ${AWS_REGION}
```

Save the security group ID — you'll need it in Step 7:
```bash
export SG_ID="sg-xxxxxxxxxxxxxxxxx"
```

---

### Step 5 — ECR + Docker Build

Create the ECR repository and push the container image:

```bash
ECR_URI="${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com"

# Create ECR repo
aws ecr create-repository \
  --repository-name nemochat \
  --region ${AWS_REGION}

# Login Docker to ECR
aws ecr get-login-password --region ${AWS_REGION} | \
  docker login --username AWS --password-stdin ${ECR_URI}

# Build the image from the backend folder
docker build -t nemochat ./backend

# Tag and push
docker tag nemochat:latest ${ECR_URI}/nemochat:latest
docker push ${ECR_URI}/nemochat:latest

echo "Image pushed: ${ECR_URI}/nemochat:latest"
```

**To update the image after code changes:**
```bash
docker build -t nemochat ./backend
docker tag nemochat:latest ${ECR_URI}/nemochat:latest
docker push ${ECR_URI}/nemochat:latest

# Force ECS to pull the new image on next task launch:
# (existing running tasks use the old image until they restart)
```

---

### Step 6 — ECS Cluster + Task Definition

```bash
# Create cluster
aws ecs create-cluster \
  --cluster-name nemochat-cluster \
  --region ${AWS_REGION}

# Create CloudWatch log group
aws logs create-log-group \
  --log-group-name /ecs/nemochat \
  --region ${AWS_REGION}

# Register task definition (edit YOUR_ACCOUNT_ID in the file first)
sed -i "s/YOUR_ACCOUNT_ID/${AWS_ACCOUNT_ID}/g" infra/ecs-task-def.json

aws ecs register-task-definition \
  --cli-input-json file://infra/ecs-task-def.json \
  --region ${AWS_REGION}

echo "Task definition registered: nemochat-task"
```

**Task spec summary:**
- CPU: 256 (0.25 vCPU)
- Memory: 512 MB
- Network: awsvpc (each task gets its own ENI)
- Image: pulled from ECR on every task launch (always latest)

---

### Step 7 — Lambda Functions

Package and deploy all three functions:

```bash
LAMBDA_ROLE="arn:aws:iam::${AWS_ACCOUNT_ID}:role/nemochat-lambda-role"

# ── nemochat-register ──────────────────────────────────────────────────────
cd lambda/register
npm install --omit=dev
zip -r /tmp/nemochat-register.zip .
cd ../..

aws lambda create-function \
  --function-name nemochat-register \
  --runtime nodejs20.x \
  --handler index.handler \
  --role ${LAMBDA_ROLE} \
  --zip-file fileb:///tmp/nemochat-register.zip \
  --timeout 30 \
  --memory-size 256 \
  --environment "Variables={DYNAMO_TABLE=nemochat-users}" \
  --region ${AWS_REGION}

# ── nemochat-login-spawn ───────────────────────────────────────────────────
cd lambda/login-spawn
npm install --omit=dev
zip -r /tmp/nemochat-login-spawn.zip .
cd ../..

aws lambda create-function \
  --function-name nemochat-login-spawn \
  --runtime nodejs20.x \
  --handler index.handler \
  --role ${LAMBDA_ROLE} \
  --zip-file fileb:///tmp/nemochat-login-spawn.zip \
  --timeout 30 \
  --memory-size 256 \
  --environment "Variables={
    DYNAMO_TABLE=nemochat-users,
    ECS_CLUSTER=nemochat-cluster,
    ECS_TASK_DEF=nemochat-task,
    SUBNET_ID=${SUBNET_ID},
    SG_ID=${SG_ID}
  }" \
  --region ${AWS_REGION}

# ── nemochat-status ────────────────────────────────────────────────────────
cd lambda/status
npm install --omit=dev
zip -r /tmp/nemochat-status.zip .
cd ../..

aws lambda create-function \
  --function-name nemochat-status \
  --runtime nodejs20.x \
  --handler index.handler \
  --role ${LAMBDA_ROLE} \
  --zip-file fileb:///tmp/nemochat-status.zip \
  --timeout 15 \
  --memory-size 128 \
  --environment "Variables={ECS_CLUSTER=nemochat-cluster}" \
  --region ${AWS_REGION}
```

**To update a Lambda after code changes:**
```bash
cd lambda/register && npm install --omit=dev && zip -r /tmp/nemochat-register.zip . && cd ../..
aws lambda update-function-code \
  --function-name nemochat-register \
  --zip-file fileb:///tmp/nemochat-register.zip \
  --region ${AWS_REGION}
```

---

### Step 8 — API Gateway

Create an HTTP API and wire it to the Lambda functions:

```bash
# Create HTTP API
API_ID=$(aws apigatewayv2 create-api \
  --name nemochat-api \
  --protocol-type HTTP \
  --cors-configuration \
    "AllowOrigins=['*'],AllowMethods=['POST','GET','OPTIONS'],AllowHeaders=['Content-Type']" \
  --region ${AWS_REGION} \
  --query 'ApiId' --output text)

echo "API ID: ${API_ID}"

# Helper function — creates one integration + route
add_route() {
    local FUNC=$1 METHOD=$2 ROUTE=$3
    FUNC_ARN=$(aws lambda get-function \
      --function-name ${FUNC} --region ${AWS_REGION} \
      --query 'Configuration.FunctionArn' --output text)

    INT_ID=$(aws apigatewayv2 create-integration \
      --api-id ${API_ID} \
      --integration-type AWS_PROXY \
      --integration-uri "arn:aws:apigateway:${AWS_REGION}:lambda:path/2015-03-31/functions/${FUNC_ARN}/invocations" \
      --payload-format-version 2.0 \
      --region ${AWS_REGION} \
      --query 'IntegrationId' --output text)

    aws apigatewayv2 create-route \
      --api-id ${API_ID} \
      --route-key "${METHOD} ${ROUTE}" \
      --target "integrations/${INT_ID}" \
      --region ${AWS_REGION} > /dev/null

    aws lambda add-permission \
      --function-name ${FUNC} \
      --statement-id "apigw-${FUNC}" \
      --action lambda:InvokeFunction \
      --principal apigateway.amazonaws.com \
      --source-arn "arn:aws:execute-api:${AWS_REGION}:${AWS_ACCOUNT_ID}:${API_ID}/*/${METHOD}${ROUTE}" \
      --region ${AWS_REGION} > /dev/null
}

add_route "nemochat-register"    "POST" "/register"
add_route "nemochat-login-spawn" "POST" "/login"
add_route "nemochat-status"      "GET"  "/status"

# Deploy ($default stage with auto-deploy)
aws apigatewayv2 create-stage \
  --api-id ${API_ID} \
  --stage-name '$default' \
  --auto-deploy \
  --region ${AWS_REGION} > /dev/null

export API_URL="https://${API_ID}.execute-api.${AWS_REGION}.amazonaws.com"
echo "API Gateway URL: ${API_URL}"
```

**Test the API is live:**
```bash
curl -s -X POST ${API_URL}/register \
  -H "Content-Type: application/json" \
  -d '{"username":"testuser","email":"t@t.com","password":"abc123","confirmPassword":"abc123"}'
# Expected: {"success":true}
```

---

### Step 9 — Wire index.html to API URL

Patch `index.html` to use the real API Gateway URL and re-upload:

```bash
python3 -c "
content = open('frontend/index.html').read()
content = content.replace('REPLACE_WITH_API_GATEWAY_URL', '${API_URL}')
open('frontend/index.html', 'w').write(content)
print('Patched.')
"

aws s3 cp frontend/index.html s3://${S3_BUCKET}/index.html
echo "Uploaded. Open: http://${S3_BUCKET}.s3-website.${AWS_REGION}.amazonaws.com"
```

---

## How Idle Shutdown Works

The watchdog lives inside `backend/server.js`:

```
Every 60 seconds:
  if (Date.now() - lastActivity) > 15 minutes:
    1. Fetch http://169.254.170.2/v2/metadata  ← ECS injects this URL into every task
    2. Parse Cluster + TaskARN from response
    3. Call ECS:StopTask on itself
    4. Container exits, Fargate billing stops
```

`lastActivity` is reset by:
- Any HTTP request (Express middleware)
- Any Socket.IO `connection` event
- Any `private_message` socket event
- When the last user disconnects — timer fast-forwards to 1 min before threshold

**Worst-case idle time before shutdown:** 15 minutes + up to 60 seconds (the interval gap).

The ECS task role (`nemochat-ecs-task-role`) grants `ecs:StopTask` permission scoped to the cluster. Without this, the StopTask call fails silently and the container keeps running.

---

## Cost Estimate (ap-south-1, Mumbai region)

| Service | Cost basis | Estimate |
|---------|-----------|----------|
| S3 | Storage + requests | < ₹1/month |
| DynamoDB | Per read/write | < ₹1/month at low traffic |
| Lambda | Per invocation (free tier: 1M/month) | ₹0 at low traffic |
| API Gateway | Per request (free tier: 1M/month) | ₹0 at low traffic |
| ECR | Image storage ~50MB | ~₹3/month |
| Fargate | 0.25 vCPU / 512MB / 15 min session | ~₹0.07 per session |
| CloudWatch Logs | Log ingestion | ~₹1/month |

**Example:** 100 chat sessions/month × ₹0.07 = **₹7/month total** (vs ₹500–1500/month for an always-on EC2/ECS service).

---

## Troubleshooting

**Login hangs at "Starting session…" for more than 60 seconds**
- Check Lambda logs: `aws logs tail /aws/lambda/nemochat-login-spawn --follow`
- Check ECS task stopped: `aws ecs describe-tasks --cluster nemochat-cluster --tasks <ARN>`
- Most common cause: `SUBNET_ID` is a private subnet (no internet access to pull ECR image). Use a public subnet or add a NAT Gateway.

**`Connection error` on Register/Login**
- Open browser DevTools → Network tab → check the `/register` or `/login` request
- If status is CORS error: API Gateway CORS config is missing — re-check Step 8
- If status is 502: Lambda threw an exception — check CloudWatch logs

**Container starts but chat.html doesn't load**
- Security group port 3000 not open — re-check Step 4
- Browser is blocking HTTP (mixed content) if you're on an HTTPS page — open S3 URL via HTTP not HTTPS, or add CloudFront with HTTPS

**ECS task stops immediately (STOPPED right after RUNNING)**
- Check container logs: `aws logs tail /ecs/nemochat --follow`
- Most likely: missing `@aws-sdk/client-ecs` in `backend/package.json` — rebuild and push Docker image

**`iam:PassRole` error in Lambda logs**
- Add `iam:PassRole` for both `ecsTaskExecutionRole` and `nemochat-ecs-task-role` to the Lambda policy (already included in `infra/lambda-policy.json`)

**Task self-stop not working (container runs forever)**
- Check container logs for `[watchdog]` lines
- Verify `nemochat-ecs-task-role` has `ecs:StopTask` permission
- The ECS metadata endpoint `169.254.170.2` is only available inside a running Fargate task — it will fail locally

**Re-deploy after code change**
```bash
# Backend change → rebuild + push Docker image
docker build -t nemochat ./backend
docker tag nemochat:latest ${ECR_URI}/nemochat:latest
docker push ${ECR_URI}/nemochat:latest
# New logins will get the new image; running sessions unaffected

# Lambda change → repackage + update
cd lambda/login-spawn && zip -r /tmp/nemochat-login-spawn.zip . && cd ../..
aws lambda update-function-code \
  --function-name nemochat-login-spawn \
  --zip-file fileb:///tmp/nemochat-login-spawn.zip

# Frontend change → re-upload to S3
aws s3 cp frontend/index.html s3://${S3_BUCKET}/index.html
```
