const express = require('express');
const multer = require('multer');
const path = require('path');
const { S3Client, PutObjectCommand } = require('@aws-sdk/client-s3');
const { DynamoDBClient } = require('@aws-sdk/client-dynamodb');
const {
  DynamoDBDocumentClient,
  PutCommand,
  QueryCommand,
  UpdateCommand
} = require('@aws-sdk/lib-dynamodb');
const {
  BedrockRuntimeClient,
  ConverseCommand
} = require('@aws-sdk/client-bedrock-runtime');
const {
  SecretsManagerClient,
  GetSecretValueCommand
} = require('@aws-sdk/client-secrets-manager');

const app = express();
const PORT = Number(process.env.PORT) || 8080;
const REGION = process.env.AWS_REGION || process.env.AWS_DEFAULT_REGION || 'us-east-1';

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 } // 10 MB max
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

const s3Client = new S3Client({ region: REGION });
const ddbClient = DynamoDBDocumentClient.from(new DynamoDBClient({ region: REGION }));
const bedrockClient = new BedrockRuntimeClient({ region: REGION });
const secretsClient = new SecretsManagerClient({ region: REGION });

let runtimeConfig = {
  s3BucketName: process.env.S3_BUCKET_NAME || '',
  goalsTable: process.env.GOALS_TABLE || 'FinSmartGoals',
  txTable: process.env.TX_TABLE || 'FinSmartTransactions',
  bedrockModelId: process.env.BEDROCK_MODEL_ID || 'amazon.nova-lite-v1:0',
  appApiKey: process.env.APP_API_KEY || ''
};

async function loadRuntimeConfig() {
  const secretName = process.env.SECRET_NAME || 'finsmart/prod/config';
  try {
    const resp = await secretsClient.send(new GetSecretValueCommand({ SecretId: secretName }));
    if (resp.SecretString) {
      const parsed = JSON.parse(resp.SecretString);
      runtimeConfig = {
        s3BucketName: parsed.S3_BUCKET_NAME || runtimeConfig.s3BucketName,
        goalsTable: parsed.GOALS_TABLE || runtimeConfig.goalsTable,
        txTable: parsed.TX_TABLE || runtimeConfig.txTable,
        bedrockModelId: parsed.BEDROCK_MODEL_ID || runtimeConfig.bedrockModelId,
        appApiKey: parsed.APP_API_KEY || runtimeConfig.appApiKey
      };
    }
  } catch (err) {
    console.warn(`Secrets Manager load skipped (${secretName}): ${err.message}`);
  }
}

function getUserId(req) {
  return (req.header('x-user-id') || req.query.userId || 'usr_eduardo_01').trim();
}

// Health check for ECS / ALB / monitoring
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', region: REGION });
});

// GET /api/dashboard — Query DynamoDB for goals, transactions, and AI insights
app.get('/api/dashboard', async (req, res) => {
  const userId = getUserId(req);

  try {
    const [goalsRes, txRes] = await Promise.all([
      ddbClient.send(new QueryCommand({
        TableName: runtimeConfig.goalsTable,
        KeyConditionExpression: 'userId = :uid',
        ExpressionAttributeValues: { ':uid': userId }
      })),
      ddbClient.send(new QueryCommand({
        TableName: runtimeConfig.txTable,
        KeyConditionExpression: 'userId = :uid',
        ExpressionAttributeValues: { ':uid': userId }
      }))
    ]);

    const items = txRes.Items || [];
    const profileItem = items.find((i) => i.type === 'USER_PROFILE') || {};
    const goals = goalsRes.Items || [];
    const transactions = items
      .filter((i) => i.type === 'TRANSACTION')
      .sort((a, b) => (b.date || '').localeCompare(a.date || ''));
    const aiInsights = items
      .filter((i) => i.type === 'AI_INSIGHT')
      .sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || ''));

    const monthlyIncome = Number(profileItem.monthlyIncome) || 0;
    const categoryTotalsMap = new Map();

    for (const tx of transactions) {
      const catName = tx.category || 'Uncategorized';
      const amt = Number(tx.amount) || 0;
      categoryTotalsMap.set(catName, (categoryTotalsMap.get(catName) || 0) + amt);
    }

    const categories = Array.from(categoryTotalsMap.entries()).map(([name, spent]) => ({
      name,
      spent: Number(spent.toFixed(2)),
      budget: Number((profileItem.categoryBudgets?.[name]) || 0)
    }));

    const totalSpent = Number(categories.reduce((acc, c) => acc + c.spent, 0).toFixed(2));
    const totalBudget = Number(categories.reduce((acc, c) => acc + c.budget, 0).toFixed(2));
    const netSavings = Number((monthlyIncome - totalSpent).toFixed(2));
    const savingsRate = monthlyIncome > 0 ? Math.round((netSavings / monthlyIncome) * 100) : 0;

    res.json({
      user: {
        userId,
        name: profileItem.name || 'FinSmart User',
        email: profileItem.email || ''
      },
      monthlyIncome,
      categories,
      goals,
      transactions,
      aiInsights,
      summary: {
        monthlyIncome,
        totalSpent,
        totalBudget,
        netSavings,
        savingsRate
      }
    });
  } catch (err) {
    console.error('GET /api/dashboard error:', err);
    res.status(500).json({ error: 'Failed to load dashboard data from DynamoDB.' });
  }
});

// POST /api/income — Persist monthly income and category budget targets in DynamoDB
app.post('/api/income', async (req, res) => {
  const userId = getUserId(req);
  const monthlyIncome = Number(req.body.monthlyIncome);
  const categoryBudgets = req.body.categoryBudgets || {};

  if (Number.isNaN(monthlyIncome) || monthlyIncome <= 0) {
    return res.status(400).json({ error: 'Valid monthlyIncome greater than 0 is required.' });
  }

  try {
    const item = {
      userId,
      recordId: 'profile_main',
      type: 'USER_PROFILE',
      monthlyIncome,
      categoryBudgets,
      updatedAt: new Date().toISOString()
    };

    await ddbClient.send(new PutCommand({
      TableName: runtimeConfig.txTable,
      Item: item
    }));

    res.json({ success: true, profile: item });
  } catch (err) {
    console.error('POST /api/income error:', err);
    res.status(500).json({ error: 'Failed to update income profile in DynamoDB.' });
  }
});

// POST /api/goals — Create a savings objective in DynamoDB
app.post('/api/goals', async (req, res) => {
  const userId = getUserId(req);
  const { name, targetAmount, currentSaved, deadline } = req.body;

  if (!name || !String(name).trim() || Number(targetAmount) <= 0) {
    return res.status(400).json({ error: 'Goal name and a positive targetAmount are required.' });
  }

  try {
    const goal = {
      userId,
      goalId: `goal_${Date.now()}`,
      name: String(name).trim(),
      targetAmount: Number(targetAmount),
      currentSaved: Number(currentSaved) || 0,
      deadline: deadline || '2027-12-31',
      createdAt: new Date().toISOString()
    };

    await ddbClient.send(new PutCommand({
      TableName: runtimeConfig.goalsTable,
      Item: goal
    }));

    res.status(201).json({ success: true, goal });
  } catch (err) {
    console.error('POST /api/goals error:', err);
    res.status(500).json({ error: 'Failed to save goal to DynamoDB.' });
  }
});

// POST /api/goals/:goalId/contribute — Increment saved amount in DynamoDB
app.post('/api/goals/:goalId/contribute', async (req, res) => {
  const userId = getUserId(req);
  const { goalId } = req.params;
  const amount = Number(req.body.amount);

  if (Number.isNaN(amount) || amount <= 0) {
    return res.status(400).json({ error: 'Contribution amount must be greater than 0.' });
  }

  try {
    const updated = await ddbClient.send(new UpdateCommand({
      TableName: runtimeConfig.goalsTable,
      Key: { userId, goalId },
      UpdateExpression: 'SET currentSaved = if_not_exists(currentSaved, :zero) + :amt, updatedAt = :ts',
      ExpressionAttributeValues: {
        ':zero': 0,
        ':amt': amount,
        ':ts': new Date().toISOString()
      },
      ReturnValues: 'ALL_NEW'
    }));

    res.json({ success: true, goal: updated.Attributes });
  } catch (err) {
    console.error('POST /api/goals/:goalId/contribute error:', err);
    res.status(500).json({ error: 'Failed to update goal contribution in DynamoDB.' });
  }
});

// POST /api/statements/upload — Upload statement file to Amazon S3
app.post('/api/statements/upload', upload.single('statement'), async (req, res) => {
  const userId = getUserId(req);

  if (!runtimeConfig.s3BucketName) {
    return res.status(500).json({ error: 'S3_BUCKET_NAME is not configured.' });
  }
  if (!req.file) {
    return res.status(400).json({ error: 'A statement file is required.' });
  }

  const safeName = req.file.originalname.replace(/[^a-zA-Z0-9._-]/g, '_');
  const s3Key = `statements/${userId}/${Date.now()}_${safeName}`;

  try {
    await s3Client.send(new PutObjectCommand({
      Bucket: runtimeConfig.s3BucketName,
      Key: s3Key,
      Body: req.file.buffer,
      ContentType: req.file.mimetype || 'application/octet-stream',
      Metadata: { userId }
    }));

    res.status(201).json({
      success: true,
      bucket: runtimeConfig.s3BucketName,
      key: s3Key,
      message: 'Statement uploaded to S3; event pipeline will parse and generate AI insights.'
    });
  } catch (err) {
    console.error('POST /api/statements/upload error:', err);
    res.status(500).json({ error: 'Failed to upload statement to Amazon S3.' });
  }
});

// POST /api/ai/advice — Invoke Amazon Bedrock and store insight in DynamoDB
app.post('/api/ai/advice', async (req, res) => {
  const userId = getUserId(req);
  const prompt = (req.body.prompt || '').trim();

  if (!prompt) {
    return res.status(400).json({ error: 'Prompt is required.' });
  }

  try {
    const cmd = new ConverseCommand({
      modelId: runtimeConfig.bedrockModelId,
      system: [
        {
          text: 'You are FinSmart AI, a practical personal finance advisor. Provide clear, actionable budgeting and savings recommendations.'
        }
      ],
      messages: [
        {
          role: 'user',
          content: [{ text: prompt }]
        }
      ],
      inferenceConfig: {
        maxTokens: 400,
        temperature: 0.3
      }
    });

    const response = await bedrockClient.send(cmd);
    const adviceText = response.output?.message?.content?.[0]?.text || 'No response generated.';

    const insight = {
      userId,
      recordId: `ai_${Date.now()}`,
      type: 'AI_INSIGHT',
      title: prompt.slice(0, 60),
      message: adviceText,
      model: runtimeConfig.bedrockModelId,
      createdAt: new Date().toISOString()
    };

    await ddbClient.send(new PutCommand({
      TableName: runtimeConfig.txTable,
      Item: insight
    }));

    res.json({ success: true, insight });
  } catch (err) {
    console.error('POST /api/ai/advice error:', err);
    res.status(502).json({ error: `Amazon Bedrock invocation failed: ${err.message}` });
  }
});

async function startServer() {
  await loadRuntimeConfig();
  app.listen(PORT, () => {
    console.log(`FinSmart AI running on port ${PORT} in region ${REGION}`);
  });
}

startServer();