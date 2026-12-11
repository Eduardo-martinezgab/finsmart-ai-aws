const express = require('express');
const multer = require('multer');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 8080;

// Multer in-memory storage (simulates receiving a file before streaming to Amazon S3)
const upload = multer({ storage: multer.memoryStorage() });

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

// ============================================================================
// MOCKED AMAZON DYNAMODB TABLES (In-Memory State)
// ============================================================================
let dbState = {
  user: {
    userId: 'usr_eduardo_01',
    name: 'Eduardo Martinez',
    email: 'eduardo@finsmart.local',
    authProvider: 'Amazon Cognito (Mock JWT)'
  },
  monthlyIncome: 7500,
  categories: [
    { id: 'cat_housing', name: 'Housing & Utilities', budget: 2400, spent: 2250, color: '#3b82f6' },
    { id: 'cat_food', name: 'Groceries & Dining', budget: 900, spent: 780, color: '#10b981' },
    { id: 'cat_transport', name: 'Transportation', budget: 450, spent: 390, color: '#f59e0b' },
    { id: 'cat_subs', name: 'Subscriptions & Cloud', budget: 250, spent: 285, color: '#ef4444' },
    { id: 'cat_discretionary', name: 'Entertainment & Misc', budget: 500, spent: 340, color: '#8b5cf6' }
  ],
  goals: [
    {
      id: 'goal_1',
      name: 'Emergency Fund (6 Months)',
      targetAmount: 15000,
      currentSaved: 9200,
      deadline: '2027-06-01'
    },
    {
      id: 'goal_2',
      name: 'Cloud Consultancy Launch Reserve',
      targetAmount: 10000,
      currentSaved: 4500,
      deadline: '2027-12-01'
    }
  ],
  transactions: [
    { id: 'tx_1', date: '2026-11-24', merchant: 'Whole Foods Market', category: 'Groceries & Dining', amount: 142.50, source: 'Seed Data' },
    { id: 'tx_2', date: '2026-11-22', merchant: 'AWS & Streaming Bundle', category: 'Subscriptions & Cloud', amount: 85.00, source: 'Seed Data' },
    { id: 'tx_3', date: '2026-11-20', merchant: 'Shell Gas Station', category: 'Transportation', amount: 54.00, source: 'Seed Data' }
  ],
  aiInsights: [
    {
      id: 'ai_1',
      title: 'Subscription Over-Budget Alert',
      severity: 'warning',
      message: 'Your Subscriptions & Cloud category ($285) has exceeded its $250 budget by $35. Auditing unused SaaS trials could redirect $420/year toward your Emergency Fund.',
      model: 'Amazon Bedrock (Claude 3.5 Sonnet - Mock)',
      createdAt: new Date().toISOString()
    },
    {
      id: 'ai_2',
      title: '50/30/20 Savings Optimization',
      severity: 'success',
      message: 'You currently have $3,455 in unallocated monthly surplus. Automating a $1,200/month transfer will complete your Emergency Fund 5 months ahead of schedule.',
      model: 'Amazon Bedrock (Claude 3.5 Sonnet - Mock)',
      createdAt: new Date().toISOString()
    }
  ],
  awsTelemetry: {
    region: 'us-east-1',
    s3UploadsCount: 1,
    lambdaInvocations: 4,
    bedrockCalls: 2,
    budgetStatus: '$0.42 / $5.00 (8.4% of AWS Budget)'
  }
};

// ============================================================================
// API ROUTES (Simulating Amazon API Gateway -> ECS / Lambda)
// ============================================================================

// 1. GET Dashboard State (DynamoDB + CloudWatch Telemetry Mock)
app.get('/api/dashboard', (req, res) => {
  const totalSpent = dbState.categories.reduce((sum, c) => sum + c.spent, 0);
  const totalBudget = dbState.categories.reduce((sum, c) => sum + c.budget, 0);
  const netSavings = dbState.monthlyIncome - totalSpent;
  const savingsRate = dbState.monthlyIncome > 0
    ? Math.round((netSavings / dbState.monthlyIncome) * 100)
    : 0;

  res.json({
    ...dbState,
    summary: {
      monthlyIncome: dbState.monthlyIncome,
      totalSpent,
      totalBudget,
      netSavings,
      savingsRate
    }
  });
});

// 2. POST Update Monthly Income (DynamoDB Update Mock)
app.post('/api/income', (req, res) => {
  const { monthlyIncome } = req.body;
  const parsed = Number(monthlyIncome);

  if (isNaN(parsed) || parsed <= 0) {
    return res.status(400).json({ error: 'Please provide a valid monthly income greater than 0.' });
  }

  dbState.monthlyIncome = parsed;
  dbState.awsTelemetry.lambdaInvocations += 1;

  res.json({
    success: true,
    message: 'Monthly income updated in DynamoDB (Mock).',
    monthlyIncome: dbState.monthlyIncome
  });
});

// 3. POST Create New Savings Objective (DynamoDB PutItem Mock)
app.post('/api/goals', (req, res) => {
  const { name, targetAmount, currentSaved, deadline } = req.body;

  if (!name || !targetAmount || Number(targetAmount) <= 0) {
    return res.status(400).json({ error: 'Goal name and a positive target amount are required.' });
  }

  const newGoal = {
    id: `goal_${Date.now()}`,
    name: name.trim(),
    targetAmount: Number(targetAmount),
    currentSaved: Number(currentSaved) || 0,
    deadline: deadline || '2027-12-31'
  };

  dbState.goals.push(newGoal);
  dbState.awsTelemetry.lambdaInvocations += 1;

  res.status(201).json({
    success: true,
    message: 'Savings objective saved to DynamoDB (Mock).',
    goal: newGoal
  });
});

// 4. POST Contribute to Savings Goal (DynamoDB UpdateItem Mock)
app.post('/api/goals/:id/contribute', (req, res) => {
  const { id } = req.params;
  const amount = Number(req.body.amount);

  if (isNaN(amount) || amount <= 0) {
    return res.status(400).json({ error: 'Contribution amount must be greater than 0.' });
  }

  const goal = dbState.goals.find(g => g.id === id);
  if (!goal) {
    return res.status(404).json({ error: 'Savings goal not found.' });
  }

  goal.currentSaved = Math.min(goal.targetAmount, goal.currentSaved + amount);
  dbState.awsTelemetry.lambdaInvocations += 1;

  res.json({
    success: true,
    message: `Added $${amount} to "${goal.name}".`,
    goal
  });
});

// 5. POST Upload Bank Statement (Mocks S3 -> EventBridge -> Lambda -> DynamoDB -> Bedrock)
app.post('/api/statements/upload', upload.single('statement'), (req, res) => {
  const fileName = req.file ? req.file.originalname : 'sample_chase_nov2026.csv';
  const s3Key = `statements/${Date.now()}_${fileName}`;

  // Mock parsed transactions from the uploaded statement
  const mockParsedTransactions = [
    {
      id: `tx_${Date.now()}_1`,
      date: new Date().toISOString().split('T')[0],
      merchant: 'Trader Joe\'s',
      category: 'Groceries & Dining',
      amount: 165.00,
      source: s3Key
    },
    {
      id: `tx_${Date.now()}_2`,
      date: new Date().toISOString().split('T')[0],
      merchant: 'Uber & Transit Pass',
      category: 'Transportation',
      amount: 72.00,
      source: s3Key
    }
  ];

  // Update DynamoDB categories & transactions
  mockParsedTransactions.forEach(tx => {
    dbState.transactions.unshift(tx);
    const cat = dbState.categories.find(c => c.name === tx.category);
    if (cat) cat.spent += tx.amount;
  });

  // Mock Amazon Bedrock generating a fresh insight based on the upload
  const groceriesCat = dbState.categories.find(c => c.name === 'Groceries & Dining');
  const isOver = groceriesCat.spent > groceriesCat.budget;

  const newInsight = {
    id: `ai_${Date.now()}`,
    title: isOver ? 'Groceries & Dining Threshold Exceeded' : 'Statement Processed Successfully',
    severity: isOver ? 'warning' : 'info',
    message: isOver
      ? `EventBridge triggered Lambda for ${fileName}. Groceries & Dining reached $${groceriesCat.spent} (budget: $${groceriesCat.budget}). Consider meal-prepping 2 extra days/week to save ~$120/month.`
      : `EventBridge triggered Lambda for ${fileName}. Added 2 transactions totaling $237.00. Your spending remains within healthy category thresholds.`,
    model: 'Amazon Bedrock (Claude 3.5 Sonnet - Mock)',
    createdAt: new Date().toISOString()
  };

  dbState.aiInsights.unshift(newInsight);
  dbState.awsTelemetry.s3UploadsCount += 1;
  dbState.awsTelemetry.lambdaInvocations += 2;
  dbState.awsTelemetry.bedrockCalls += 1;

  res.status(201).json({
    success: true,
    pipeline: ['Amazon S3 (Uploaded)', 'Amazon EventBridge (Routed)', 'AWS Lambda (Parsed)', 'Amazon DynamoDB (Saved)', 'Amazon Bedrock (Analyzed)'],
    s3Key,
    addedTransactions: mockParsedTransactions,
    aiInsight: newInsight
  });
});

// 6. POST Ask Amazon Bedrock AI Advisor (Mocked Prompt Evaluation)
app.post('/api/ai/advice', (req, res) => {
  const { prompt } = req.body;
  if (!prompt || !prompt.trim()) {
    return res.status(400).json({ error: 'Please enter a financial question.' });
  }

  const totalSpent = dbState.categories.reduce((sum, c) => sum + c.spent, 0);
  const surplus = dbState.monthlyIncome - totalSpent;
  const overBudgetCats = dbState.categories.filter(c => c.spent > c.budget).map(c => c.name);

  let reply = `Based on your monthly income of $${dbState.monthlyIncome.toLocaleString()} and current spending of $${totalSpent.toLocaleString()}, you have a monthly surplus of $${surplus.toLocaleString()}. `;

  if (overBudgetCats.length > 0) {
    reply += `Priority action: trim spending in ${overBudgetCats.join(', ')} where you are currently over budget. `;
  }

  if (prompt.toLowerCase().includes('goal') || prompt.toLowerCase().includes('save')) {
    const primaryGoal = dbState.goals[0];
    if (primaryGoal) {
      const remaining = primaryGoal.targetAmount - primaryGoal.currentSaved;
      const months = Math.max(1, Math.ceil(remaining / Math.max(200, surplus * 0.4)));
      reply += `Allocating 40% of your surplus (~$${Math.round(surplus * 0.4)}/mo) to "${primaryGoal.name}" will close the remaining $${remaining.toLocaleString()} gap in roughly ${months} months.`;
    }
  } else {
    reply += `For your question ("${prompt.trim()}"), I recommend applying the 50/30/20 rule: keep essentials under $${Math.round(dbState.monthlyIncome * 0.5).toLocaleString()}, discretionary under $${Math.round(dbState.monthlyIncome * 0.3).toLocaleString()}, and automate at least $${Math.round(dbState.monthlyIncome * 0.2).toLocaleString()} into high-yield savings.`;
  }

  const insight = {
    id: `ai_${Date.now()}`,
    title: `Bedrock Response: "${prompt.trim().slice(0, 40)}${prompt.length > 40 ? '...' : ''}"`,
    severity: 'info',
    message: reply,
    model: 'Amazon Bedrock (Mock)',
    createdAt: new Date().toISOString()
  };

  dbState.aiInsights.unshift(insight);
  dbState.awsTelemetry.bedrockCalls += 1;

  res.json({ success: true, insight });
});

app.listen(PORT, () => {
  console.log(`FinSmart AI (Local AWS Mock) running at http://localhost:${PORT}`);
});