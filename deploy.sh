#!/usr/bin/env bash
# ─────────────────────────────────────────────────────────────────────────────
# NemoChat On-Demand — Full Deployment Script
# Region: ap-south-1 (Mumbai)
#
# Usage:
#   1. Fill in the variables in the CONFIG section below.
#   2. chmod +x deploy.sh
#   3. ./deploy.sh
#
# Prerequisites: aws-cli v2, docker, node 20+, npm, zip
# ─────────────────────────────────────────────────────────────────────────────
set -euo pipefail

# ─── CONFIG — edit these ──────────────────────────────────────────────────────
AWS_ACCOUNT_ID="YOUR_ACCOUNT_ID"
AWS_REGION="ap-south-1"
VPC_ID="YOUR_VPC_ID"
SUBNET_ID="YOUR_PUBLIC_SUBNET_ID"   # must be a public subnet (auto-assign public IP)
S3_BUCKET="nemochat-frontend"        # must be globally unique
DYNAMO_TABLE="nemochat-users"
ECR_REPO="nemochat"
ECS_CLUSTER="nemochat-cluster"
ECS_TASK_FAMILY="nemochat-task"
# ─────────────────────────────────────────────────────────────────────────────

ECR_URI="${AWS_ACCOUNT_ID}.dkr.ecr.${AWS_REGION}.amazonaws.com/${ECR_REPO}"

echo ""
echo "╔══════════════════════════════════════════════════════════════╗"
echo "║          NemoChat On-Demand — Deploying to AWS               ║"
echo "╚══════════════════════════════════════════════════════════════╝"
echo ""

# ── Step 1: S3 Static Hosting ────────────────────────────────────────────────
echo "▶  [1/9] Creating S3 bucket and uploading frontend..."

aws s3 mb "s3://${S3_BUCKET}" --region "${AWS_REGION}" 2>/dev/null || true

aws s3api put-public-access-block \
  --bucket "${S3_BUCKET}" \
  --public-access-block-configuration \
    "BlockPublicAcls=false,IgnorePublicAcls=false,BlockPublicPolicy=false,RestrictPublicBuckets=false"

aws s3api put-bucket-policy \
  --bucket "${S3_BUCKET}" \
  --policy "{
    \"Version\":\"2012-10-17\",
    \"Statement\":[{
      \"Effect\":\"Allow\",
      \"Principal\":\"*\",
      \"Action\":\"s3:GetObject\",
      \"Resource\":\"arn:aws:s3:::${S3_BUCKET}/*\"
    }]
  }"

aws s3 website "s3://${S3_BUCKET}" \
  --index-document index.html \
  --error-document index.html

aws s3 cp frontend/index.html       "s3://${S3_BUCKET}/index.html"
aws s3 cp backend/public/nemochat.png "s3://${S3_BUCKET}/nemochat.png"

S3_URL="http://${S3_BUCKET}.s3-website.${AWS_REGION}.amazonaws.com"
echo "   ✓ S3 URL: ${S3_URL}"

# ── Step 2: DynamoDB ─────────────────────────────────────────────────────────
echo "▶  [2/9] Creating DynamoDB table..."

aws dynamodb create-table \
  --table-name "${DYNAMO_TABLE}" \
  --attribute-definitions AttributeName=username,AttributeType=S \
  --key-schema AttributeName=username,KeyType=HASH \
  --billing-mode PAY_PER_REQUEST \
  --region "${AWS_REGION}" 2>/dev/null || echo "   (table already exists — skipping)"

echo "   ✓ DynamoDB table: ${DYNAMO_TABLE}"

# ── Step 3: IAM Roles ────────────────────────────────────────────────────────
echo "▶  [3/9] Creating IAM roles..."

# Lambda execution role
aws iam create-role \
  --role-name nemochat-lambda-role \
  --assume-role-policy-document '{
    "Version":"2012-10-17",
    "Statement":[{
      "Effect":"Allow",
      "Principal":{"Service":"lambda.amazonaws.com"},
      "Action":"sts:AssumeRole"
    }]
  }' 2>/dev/null || echo "   (lambda role exists — skipping)"

# Replace placeholder in policy and attach
sed "s/YOUR_ACCOUNT_ID/${AWS_ACCOUNT_ID}/g" infra/lambda-policy.json > /tmp/lambda-policy-final.json
aws iam put-role-policy \
  --role-name nemochat-lambda-role \
  --policy-name nemochat-lambda-policy \
  --policy-document file:///tmp/lambda-policy-final.json

# ECS task role (for container self-stop)
aws iam create-role \
  --role-name nemochat-ecs-task-role \
  --assume-role-policy-document '{
    "Version":"2012-10-17",
    "Statement":[{
      "Effect":"Allow",
      "Principal":{"Service":"ecs-tasks.amazonaws.com"},
      "Action":"sts:AssumeRole"
    }]
  }' 2>/dev/null || echo "   (ecs task role exists — skipping)"

sed "s/YOUR_ACCOUNT_ID/${AWS_ACCOUNT_ID}/g" infra/ecs-task-role-policy.json > /tmp/ecs-task-policy-final.json
aws iam put-role-policy \
  --role-name nemochat-ecs-task-role \
  --policy-name nemochat-ecs-task-policy \
  --policy-document file:///tmp/ecs-task-policy-final.json

# ECS task execution role (pull ECR image, write CloudWatch logs)
aws iam create-role \
  --role-name ecsTaskExecutionRole \
  --assume-role-policy-document '{
    "Version":"2012-10-17",
    "Statement":[{
      "Effect":"Allow",
      "Principal":{"Service":"ecs-tasks.amazonaws.com"},
      "Action":"sts:AssumeRole"
    }]
  }' 2>/dev/null || echo "   (ecsTaskExecutionRole exists — skipping)"

aws iam attach-role-policy \
  --role-name ecsTaskExecutionRole \
  --policy-arn arn:aws:iam::aws:policy/service-role/AmazonECSTaskExecutionRolePolicy \
  2>/dev/null || true

echo "   ✓ IAM roles ready"

# ── Step 4: Security Group ───────────────────────────────────────────────────
echo "▶  [4/9] Creating security group for containers..."

SG_ID=$(aws ec2 create-security-group \
  --group-name nemochat-task-sg \
  --description "NemoChat container port 3000" \
  --vpc-id "${VPC_ID}" \
  --region "${AWS_REGION}" \
  --query 'GroupId' --output text 2>/dev/null) || \
SG_ID=$(aws ec2 describe-security-groups \
  --filters Name=group-name,Values=nemochat-task-sg \
  --query 'SecurityGroups[0].GroupId' --output text)

aws ec2 authorize-security-group-ingress \
  --group-id "${SG_ID}" \
  --protocol tcp --port 3000 --cidr 0.0.0.0/0 \
  --region "${AWS_REGION}" 2>/dev/null || true

echo "   ✓ Security group: ${SG_ID}"

# ── Step 5: ECR + Docker Build & Push ────────────────────────────────────────
echo "▶  [5/9] Building and pushing Docker image to ECR..."

aws ecr create-repository \
  --repository-name "${ECR_REPO}" \
  --region "${AWS_REGION}" 2>/dev/null || echo "   (ECR repo exists — skipping)"

aws ecr get-login-password --region "${AWS_REGION}" | \
  docker login --username AWS --password-stdin "${ECR_URI}"

docker build -t "${ECR_REPO}" ./backend
docker tag "${ECR_REPO}:latest" "${ECR_URI}:latest"
docker push "${ECR_URI}:latest"
echo "   ✓ Image pushed: ${ECR_URI}:latest"

# ── Step 6: ECS Cluster + Task Definition ────────────────────────────────────
echo "▶  [6/9] Creating ECS cluster and task definition..."

aws ecs create-cluster \
  --cluster-name "${ECS_CLUSTER}" \
  --region "${AWS_REGION}" 2>/dev/null || true

sed -e "s/YOUR_ACCOUNT_ID/${AWS_ACCOUNT_ID}/g" \
  infra/ecs-task-def.json > /tmp/ecs-task-def-final.json

aws ecs register-task-definition \
  --cli-input-json file:///tmp/ecs-task-def-final.json \
  --region "${AWS_REGION}"

echo "   ✓ ECS cluster: ${ECS_CLUSTER}, task: ${ECS_TASK_FAMILY}"

# ── Step 7: Lambda Functions ─────────────────────────────────────────────────
echo "▶  [7/9] Deploying Lambda functions..."

LAMBDA_ROLE_ARN="arn:aws:iam::${AWS_ACCOUNT_ID}:role/nemochat-lambda-role"

deploy_lambda() {
    local NAME=$1
    local DIR=$2
    echo "   Packaging ${NAME}..."
    cd "${DIR}"
    npm install --omit=dev --quiet
    zip -qr "/tmp/${NAME}.zip" .
    cd - > /dev/null

    # Create or update
    if aws lambda get-function --function-name "${NAME}" --region "${AWS_REGION}" &>/dev/null; then
        aws lambda update-function-code \
          --function-name "${NAME}" \
          --zip-file "fileb:///tmp/${NAME}.zip" \
          --region "${AWS_REGION}" > /dev/null
        echo "   ✓ Updated ${NAME}"
    else
        aws lambda create-function \
          --function-name "${NAME}" \
          --runtime nodejs20.x \
          --handler index.handler \
          --role "${LAMBDA_ROLE_ARN}" \
          --zip-file "fileb:///tmp/${NAME}.zip" \
          --timeout 30 \
          --memory-size 256 \
          --region "${AWS_REGION}" > /dev/null
        echo "   ✓ Created ${NAME}"
    fi
}

deploy_lambda "nemochat-register"    "lambda/register"
deploy_lambda "nemochat-login-spawn" "lambda/login-spawn"
deploy_lambda "nemochat-status"      "lambda/status"

# Set env vars on login-spawn and status Lambdas
aws lambda update-function-configuration \
  --function-name nemochat-login-spawn \
  --environment "Variables={
    DYNAMO_TABLE=${DYNAMO_TABLE},
    ECS_CLUSTER=${ECS_CLUSTER},
    ECS_TASK_DEF=${ECS_TASK_FAMILY},
    SUBNET_ID=${SUBNET_ID},
    SG_ID=${SG_ID},
    AWS_REGION_OVERRIDE=${AWS_REGION}
  }" \
  --region "${AWS_REGION}" > /dev/null

aws lambda update-function-configuration \
  --function-name nemochat-register \
  --environment "Variables={DYNAMO_TABLE=${DYNAMO_TABLE}}" \
  --region "${AWS_REGION}" > /dev/null

aws lambda update-function-configuration \
  --function-name nemochat-status \
  --environment "Variables={ECS_CLUSTER=${ECS_CLUSTER}}" \
  --region "${AWS_REGION}" > /dev/null

echo "   ✓ Lambda env vars configured"

# ── Step 8: API Gateway ───────────────────────────────────────────────────────
echo "▶  [8/9] Creating API Gateway..."

API_ID=$(aws apigatewayv2 create-api \
  --name nemochat-api \
  --protocol-type HTTP \
  --cors-configuration \
    "AllowOrigins=['*'],AllowMethods=['POST','GET','OPTIONS'],AllowHeaders=['Content-Type']" \
  --region "${AWS_REGION}" \
  --query 'ApiId' --output text)

create_lambda_route() {
    local FUNC_NAME=$1
    local METHOD=$2
    local ROUTE_KEY=$3

    FUNC_ARN=$(aws lambda get-function \
      --function-name "${FUNC_NAME}" \
      --region "${AWS_REGION}" \
      --query 'Configuration.FunctionArn' --output text)

    INT_ID=$(aws apigatewayv2 create-integration \
      --api-id "${API_ID}" \
      --integration-type AWS_PROXY \
      --integration-uri "arn:aws:apigateway:${AWS_REGION}:lambda:path/2015-03-31/functions/${FUNC_ARN}/invocations" \
      --payload-format-version 2.0 \
      --region "${AWS_REGION}" \
      --query 'IntegrationId' --output text)

    aws apigatewayv2 create-route \
      --api-id "${API_ID}" \
      --route-key "${METHOD} ${ROUTE_KEY}" \
      --target "integrations/${INT_ID}" \
      --region "${AWS_REGION}" > /dev/null

    # Grant API Gateway permission to invoke Lambda
    aws lambda add-permission \
      --function-name "${FUNC_NAME}" \
      --statement-id "apigw-${FUNC_NAME}" \
      --action lambda:InvokeFunction \
      --principal apigateway.amazonaws.com \
      --source-arn "arn:aws:execute-api:${AWS_REGION}:${AWS_ACCOUNT_ID}:${API_ID}/*/${METHOD}${ROUTE_KEY}" \
      --region "${AWS_REGION}" > /dev/null 2>&1 || true
}

create_lambda_route "nemochat-register"    "POST" "/register"
create_lambda_route "nemochat-login-spawn" "POST" "/login"
create_lambda_route "nemochat-status"      "GET"  "/status"

# Deploy to $default stage
aws apigatewayv2 create-stage \
  --api-id "${API_ID}" \
  --stage-name '$default' \
  --auto-deploy \
  --region "${AWS_REGION}" > /dev/null

API_URL="https://${API_ID}.execute-api.${AWS_REGION}.amazonaws.com"
echo "   ✓ API Gateway URL: ${API_URL}"

# ── Step 9: Patch index.html with real API URL and re-upload ─────────────────
echo "▶  [9/9] Patching index.html with API URL and re-uploading..."

python3 -c "
import sys
content = open('frontend/index.html').read()
content = content.replace('REPLACE_WITH_API_GATEWAY_URL', '${API_URL}')
open('frontend/index.html', 'w').write(content)
"
aws s3 cp frontend/index.html "s3://${S3_BUCKET}/index.html"
echo "   ✓ index.html updated with API URL"

# ── Done ──────────────────────────────────────────────────────────────────────
echo ""
echo "╔══════════════════════════════════════════════════════════════╗"
echo "║                   DEPLOYMENT COMPLETE                       ║"
echo "╠══════════════════════════════════════════════════════════════╣"
echo "║  Frontend URL : ${S3_URL}"
echo "║  API Gateway  : ${API_URL}"
echo "║  ECS Cluster  : ${ECS_CLUSTER}"
echo "║  DynamoDB     : ${DYNAMO_TABLE}"
echo "╚══════════════════════════════════════════════════════════════╝"
echo ""
echo "Open the Frontend URL in your browser to start using NemoChat."
