import { Client, GatewayIntentBits, REST, Routes, SlashCommandBuilder } from 'discord.js';
import OpenAI from 'openai';
import dotenv from 'dotenv';
import { philosophers, getPhilosopherList, getPhilosopher } from './philosophers.js';

dotenv.config();

// Conversation Memory System for Natural Dialogue
class ConversationMemory {
  constructor(maxMessages = 100) {
    this.conversationHistory = [];
    this.maxMessages = maxMessages;
    this.currentPhilosopher = null;
  }

  addMessage(role, content) {
    this.conversationHistory.push({ role, content });
    
    // Trim old messages if needed (GPT-5 has 400K context, so we can be generous)
    if (this.conversationHistory.length > this.maxMessages) {
      this.conversationHistory = this.conversationHistory.slice(-this.maxMessages);
    }
  }

  switchPhilosopher(philosopher) {
    if (!philosopher) {
      throw new Error('Invalid philosopher provided');
    }
    // Keep conversation history, just update current philosopher
    this.currentPhilosopher = philosopher;
  }

  getContext() {
    if (!this.currentPhilosopher) return [];
    
    return [
      { role: "system", content: this.currentPhilosopher.prompt },
      ...this.conversationHistory
    ];
  }

  clear() {
    this.conversationHistory = [];
    this.currentPhilosopher = null;
  }

  getMessageCount() {
    return this.conversationHistory.length;
  }

  // Rough token estimation (1 token ≈ 4 characters)
  estimateTokens() {
    return Math.ceil(JSON.stringify(this.getContext()).length / 4);
  }
}

// Discord Client Setup
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers
  ]
});

// OpenAI Setup with GPT-5
const openai = new OpenAI({
  apiKey: process.env.OPENAI_API_KEY
});

// Conversation storage per channel
const channelConversations = new Map();

// Rate limiting storage (10 requests per minute per user)
const rateLimiter = new Map();

// Track pending responses to prevent race conditions
const pendingResponses = new Set();

// Get or create conversation for channel
function getConversation(channelId) {
  if (!channelConversations.has(channelId)) {
    channelConversations.set(channelId, new ConversationMemory());
  }
  return channelConversations.get(channelId);
}

// Rate limiting check
function checkRateLimit(userId) {
  const now = Date.now();
  const userLimits = rateLimiter.get(userId) || [];
  
  // Remove old entries (older than 1 minute)
  const recentRequests = userLimits.filter(time => now - time < 60000);
  
  if (recentRequests.length >= 10) {
    return false;
  }
  
  recentRequests.push(now);
  rateLimiter.set(userId, recentRequests);
  return true;
}

// Generate response using GPT-5
async function generateResponse(conversation, userInput, userId) {
  // Check rate limit
  if (!checkRateLimit(userId)) {
    throw new Error('RATE_LIMITED');
  }

  // Validate input
  if (!userInput || userInput.trim().length === 0) {
    throw new Error('EMPTY_INPUT');
  }

  if (userInput.length > 2000) {
    throw new Error('INPUT_TOO_LONG');
  }

  conversation.addMessage("user", userInput);
  
  // Check token estimate (be conservative with 400K limit)
  const estimatedTokens = conversation.estimateTokens();
  if (estimatedTokens > 350000) {
    // Trim old messages but keep recent context
    const recentMessages = conversation.conversationHistory.slice(-20);
    conversation.conversationHistory = recentMessages;
  }
  
  try {
    const completion = await openai.chat.completions.create({
      model: "gpt-5",
      messages: conversation.getContext(),
      reasoning_effort: "medium",
      verbosity: "medium"
    });
    
    const response = completion.choices[0].message.content;
    console.log(`GPT-5 response: "${response}"`);
    console.log(`Full completion:`, JSON.stringify(completion, null, 2));
    conversation.addMessage("assistant", response);
    return response;
  } catch (error) {
    console.error('OpenAI error:', error);
    throw error;
  }
}

// Minimal Slash Commands
const commands = [
  new SlashCommandBuilder()
    .setName('philosopher')
    .setDescription('Switch to a different philosopher')
    .addStringOption(option =>
      option.setName('name')
        .setDescription('Choose a philosopher')
        .setRequired(true)
        .addChoices(
          { name: 'Socrates', value: 'socrates' },
          { name: 'Plato', value: 'plato' },
          { name: 'Aristotle', value: 'aristotle' },
          { name: 'Marcus Aurelius', value: 'marcus_aurelius' },
          { name: 'Nietzsche', value: 'nietzsche' },
          { name: 'Confucius', value: 'confucius' },
          { name: 'Laozi', value: 'laozi' },
          { name: 'Kierkegaard', value: 'kierkegaard' },
          { name: 'Thomas Kuhn', value: 'kuhn' }
        )),
  
  new SlashCommandBuilder()
    .setName('discuss')
    .setDescription('Send a message to the current philosopher')
    .addStringOption(option =>
      option.setName('message')
        .setDescription('Your message to the philosopher')
        .setRequired(true)),
  
  new SlashCommandBuilder()
    .setName('forget')
    .setDescription('Clear the conversation and start fresh'),
  
  new SlashCommandBuilder()
    .setName('philohelp')
    .setDescription('Show available philosophers and how to use the bot')
].map(command => command.toJSON());

// Bot ready event
client.once('ready', async () => {
  console.log(`Philosopher Bot logged in as ${client.user.tag}!`);
  
  try {
    const rest = new REST({ version: '10' }).setToken(process.env.DISCORD_BOT_TOKEN);
    
    console.log('Started refreshing application (/) commands.');
    
    await rest.put(
      Routes.applicationCommands(client.user.id),
      { body: commands }
    );
    
    console.log('Successfully reloaded application (/) commands.');
  } catch (error) {
    console.error('Error registering commands:', error);
  }
});

// Slash command interactions
client.on('interactionCreate', async interaction => {
  if (!interaction.isChatInputCommand()) return;
  
  console.log(`Received command: ${interaction.commandName}`);
  const channelId = interaction.channelId;
  
  try {
    switch (interaction.commandName) {
      case 'philosopher':
        const philosopherName = interaction.options.getString('name');
        const philosopher = getPhilosopher(philosopherName);
        
        if (!philosopher) {
          await interaction.reply('That philosopher is not available. Use `/help` to see options.');
          return;
        }
        
        const conversation = getConversation(channelId);
        conversation.switchPhilosopher(philosopher);
        await interaction.reply(`⚡ **${philosopher.name}** joins the conversation.`);
        break;
      
      case 'discuss':
        const discussConversation = getConversation(channelId);
        
        if (!discussConversation.currentPhilosopher) {
          await interaction.reply('No philosopher is present. Use `/philosopher` to summon one first.');
          return;
        }
        
        await interaction.deferReply();
        
        const message = interaction.options.getString('message');
        
        try {
          const response = await generateResponse(discussConversation, message, interaction.user.id);
          
          // Handle long responses same as natural conversation
          const fullMessage = `**${discussConversation.currentPhilosopher.name}:** ${response}`;
          
          if (fullMessage.length <= 2000) {
            await interaction.editReply(fullMessage);
          } else {
            const maxChunkSize = 1800;
            const chunks = [];
            let remaining = response;
            
            while (remaining.length > 0) {
              if (remaining.length <= maxChunkSize) {
                chunks.push(remaining);
                break;
              }
              
              let cutPoint = remaining.lastIndexOf('. ', maxChunkSize);
              if (cutPoint === -1 || cutPoint < maxChunkSize * 0.5) {
                cutPoint = remaining.lastIndexOf(' ', maxChunkSize);
                if (cutPoint === -1) cutPoint = maxChunkSize;
              } else {
                cutPoint += 2;
              }
              
              chunks.push(remaining.substring(0, cutPoint).trim());
              remaining = remaining.substring(cutPoint).trim();
            }
            
            await interaction.editReply(`**${discussConversation.currentPhilosopher.name}:** ${chunks[0]}`);
            for (let i = 1; i < chunks.length; i++) {
              await interaction.followUp(chunks[i]);
            }
          }
        } catch (error) {
          if (error.message === 'RATE_LIMITED') {
            await interaction.editReply('Please wait before starting another discussion.');
          } else {
            console.error('Discuss error:', error);
            await interaction.editReply('The philosopher needs a moment. Please try again.');
          }
        }
        break;
      
      case 'forget':
        const forgetConversation = getConversation(channelId);
        forgetConversation.clear();
        await interaction.reply('💭 The conversation is cleared. Fresh start!');
        break;
      
      case 'philohelp':
        const helpConversation = getConversation(channelId);
        const helpEmbed = {
          color: 0x5865F2,
          title: '📚 Philosophy Bot',
          description: 'Engage in natural dialogue with great philosophers!',
          fields: [
            {
              name: '🧙 Available Philosophers',
              value: '• **Socrates** - The questioner\n• **Plato** - The idealist\n• **Aristotle** - The systematizer\n• **Marcus Aurelius** - The stoic emperor\n• **Nietzsche** - The provocateur\n• **Confucius** - The sage\n• **Laozi** - The mystic\n• **Kierkegaard** - The existentialist\n• **Thomas Kuhn** - The historian of science'
            },
            {
              name: '💬 How to Use',
              value: '1. `/philosopher [name]` - Choose a philosopher\n2. **Just start talking!** Type naturally in the channel\n3. `/discuss [topic]` - Start a focused discussion\n4. `/forget` - Clear conversation\n5. `/philohelp` - Show this guide'
            },
            {
              name: '✨ Current Philosopher',
              value: helpConversation.currentPhilosopher 
                ? `${helpConversation.currentPhilosopher.name} is active`
                : 'None active - use `/philosopher` to start'
            },
            {
              name: '🗣️ Natural Dialogue',
              value: 'Have real conversations! Say things like:\n"I think justice is..." \n"But what about..."\n"Socrates, do you agree that..."\n"That\'s interesting, however..."'
            }
          ],
          footer: {
            text: 'Powered by GPT-5 • Philosophers remember the conversation'
          }
        };
        
        await interaction.reply({ embeds: [helpEmbed] });
        break;
    }
  } catch (error) {
    console.error('Command error:', error);
    try {
      await interaction.reply('Something went wrong. Please try again.');
    } catch (replyError) {
      console.error('Failed to send error message:', replyError);
    }
  }
});


// Error handling
client.on('error', error => {
  console.error('Discord client error:', error);
});

process.on('unhandledRejection', error => {
  console.error('Unhandled promise rejection:', error);
});

// Login
client.login(process.env.DISCORD_BOT_TOKEN);