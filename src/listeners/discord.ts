/**
 * sportsclaw — Discord Listener (Sprint 1)
 *
 * Enhanced Discord bot with rich embeds (TheSportsDB logos), interactive
 * buttons (Box Score / Play-by-Play / Full Stats), and native polls.
 *
 * Environment:
 *   DISCORD_BOT_TOKEN    — Your Discord bot token
 *   SPORTSCLAW_PROVIDER  — LLM provider (anthropic, openai, google, azure-foundry)
 *   ANTHROPIC_API_KEY / OPENAI_API_KEY / GOOGLE_GENERATIVE_AI_API_KEY / AZURE_FOUNDRY_API_KEY
 *   ALLOWED_USERS        — Comma-separated Discord user IDs (optional whitelist)
 *
 * Feature flags (set in ~/.sportsclaw/config.json or env):
 *   DISCORD_FEATURE_EMBEDS=false   — Disable rich embeds
 *   DISCORD_FEATURE_BUTTONS=false  — Disable action buttons
 *   DISCORD_FEATURE_POLLS=false    — Disable native polls
 *
 * The bot responds to:
 *   - Direct mentions (@sportsclaw <question>)
 *   - Messages starting with `!sportsclaw <question>` (configurable via DISCORD_PREFIX)
 */

import { spawn } from "node:child_process";
import { sportsclawEngine } from "../engine.js";
import { splitMessage, saveImageToDisk, saveVideoToDisk } from "../utils.js";
import { isGameRelatedResponse, formatTextForDiscord } from "../formatters/index.js";
import {
  detectSport, detectLeague, getFilteredButtons, getFollowUpPrompt,
  getSportDisplayName, getQuickActionPrompt, getSportNavRow,
  SPORT_MENU_ROWS, SPORT_QUICK_ACTION_ROWS,
} from "../buttons.js";
import type { DetectedSport } from "../buttons.js";
import { loadConfig } from "../config.js";
import type { DiscordFeaturesConfig } from "../config.js";
import {
  AskUserQuestionHalt,
  saveSuspendedState,
  loadSuspendedState,
  clearSuspendedState,
} from "../ask.js";
import type { ApprovalDecision } from "../approval.js";
import {
  APPROVAL_BUTTONS,
  PendingApprovals,
  approvalButtonId,
  describeOutcome,
  formatApprovalPrompt,
  parseApprovalButton,
} from "./approvals.js";
import {
  getAllowedUsers,
  ButtonContextStore,
  buildListenerEngineConfig,
  formatListenerError,
} from "./shared.js";
import { gameSubscriptionStore } from "../game-subscriptions.js";
import { GameAlertService, publishGameEvent } from "../game-alerts.js";
import { createAlertJudge } from "../alert-worthiness.js";
import { detectGameEvents, normalizeScoreboard } from "../game-events.js";
import { executePythonBridge } from "../tools.js";
import type { GameState, sportsclawConfig } from "../types.js";

const PREFIX = process.env.DISCORD_PREFIX || "!sportsclaw";

// ---------------------------------------------------------------------------
// Feature flags — resolved once at startup
// ---------------------------------------------------------------------------

function resolveFeatures(): Required<DiscordFeaturesConfig> {
  const config = loadConfig();
  const saved = config.chatIntegrations?.discord?.features ?? {};

  const flag = (envKey: string, configVal: boolean | undefined, defaultVal: boolean): boolean => {
    const env = process.env[envKey];
    if (env !== undefined) return env !== "false" && env !== "0";
    return configVal ?? defaultVal;
  };

  return {
    polls: flag("DISCORD_FEATURE_POLLS", saved.polls, true),
    embeds: flag("DISCORD_FEATURE_EMBEDS", saved.embeds, true),
    buttons: flag("DISCORD_FEATURE_BUTTONS", saved.buttons, true),
    reactions: flag("DISCORD_FEATURE_REACTIONS", saved.reactions, false),
    gameThreads: flag("DISCORD_FEATURE_GAME_THREADS", saved.gameThreads, false),
  };
}

// ---------------------------------------------------------------------------
// Poll detection
// ---------------------------------------------------------------------------

/**
 * Detect if the prompt is a "who wins?" style question.
 * Returns the two team names if found, null otherwise.
 */
function detectPollTeams(prompt: string): { team1: string; team2: string } | null {
  const isPollIntent = /who(?:'s gonna| will| do you think)?\s+win|predict|who\s+takes\s+it/i.test(prompt);
  if (!isPollIntent) return null;

  const vsMatch = prompt.match(
    /\b([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,3})\s+(?:vs\.?|versus|or)\s+([A-Z][a-z]+(?:\s+[A-Z][a-z]+){0,3})\b/i
  );
  if (vsMatch) {
    return {
      team1: vsMatch[1].trim(),
      team2: vsMatch[2].trim(),
    };
  }
  return null;
}

// ---------------------------------------------------------------------------
// Button context store — module-scoped instance shared across the listener.
// ---------------------------------------------------------------------------

const buttonContexts = new ButtonContextStore();

function storeButtonContext(prompt: string, userId: string, sport: DetectedSport): string {
  return buttonContexts.store(prompt, userId, sport);
}

// ---------------------------------------------------------------------------
// Game alert loop
// ---------------------------------------------------------------------------

function startDiscordGameAlertLoop(
  client: import("discord.js").Client,
  engineConfig: Partial<sportsclawConfig>
): () => void {
  const service = new GameAlertService({
    store: gameSubscriptionStore,
    platform: "discord",
    judge: createAlertJudge(),
    deliver: async (target, text) => {
      try {
        const ch = await client.channels.fetch(target.chatId);
        if (ch && ch.isTextBased() && "send" in ch) {
          await (ch as import("discord.js").TextChannel).send(text);
          return true;
        }
      } catch (err) {
        console.error(`[sportsclaw] discord alert deliver error: ${err instanceof Error ? err.message : err}`);
      }
      return false;
    },
    runEngine: async (prompt, sub) => {
      const engine = new sportsclawEngine(engineConfig);
      return engine.run(prompt, { userId: sub.userId, platform: "discord", chatId: sub.chatId });
    },
  });

  const lastStates = new Map<string, GameState>();
  let stopped = false;
  const POLL_MS = 20_000;

  const tick = async () => {
    if (stopped) return;
    try {
      const sports = await gameSubscriptionStore.activeSports();
      for (const sport of sports) {
        const res = await executePythonBridge(sport, "scores", {}, engineConfig);
        if (!res.success) continue;
        for (const curr of normalizeScoreboard(sport, res.data)) {
          const prev = lastStates.get(curr.gameId);
          for (const event of detectGameEvents(prev, curr)) {
            void publishGameEvent(event);
            await service.handleEvent(event);
          }
          lastStates.set(curr.gameId, curr);
        }
      }
    } catch (err) {
      console.error(`[sportsclaw] discord alert loop tick error: ${err instanceof Error ? err.message : err}`);
    }
    if (!stopped) setTimeout(tick, POLL_MS);
  };

  setTimeout(tick, POLL_MS);
  console.error("[sportsclaw] discord game alert loop started");
  return () => { stopped = true; };
}

// ---------------------------------------------------------------------------
// Main listener
// ---------------------------------------------------------------------------

export async function startDiscordListener(): Promise<void> {
  // Process-level safety net — same rationale as the Telegram listener.
  // discord.js handles its own gateway reconnects, but a Node-level unhandled
  // rejection elsewhere can otherwise leave the process "alive" but degraded.
  process.on("unhandledRejection", (reason) => {
    console.error(`[sportsclaw] unhandledRejection: ${String(reason)}`);
    process.exit(1);
  });
  process.on("uncaughtException", (err) => {
    console.error(`[sportsclaw] uncaughtException: ${err.stack ?? err.message}`);
    process.exit(1);
  });

  // Dynamic import — discord.js is an optional dependency
  let Discord: typeof import("discord.js");
  try {
    Discord = await import("discord.js");
  } catch {
    console.error("Error: discord.js is not installed.");
    console.error("Install it with: npm install discord.js");
    process.exit(1);
  }

  const {
    Client,
    GatewayIntentBits,
    Partials,
    ActionRowBuilder,
    ButtonBuilder,
    ButtonStyle,
    REST,
    Routes,
    SlashCommandBuilder,
  } = Discord;

  const features = resolveFeatures();
  const allowedUsers = getAllowedUsers();

  if (allowedUsers) {
    console.log(
      `[sportsclaw] User whitelist active: ${allowedUsers.size} user(s) allowed`
    );
  }

  console.log(
    `[sportsclaw] Discord features: embeds=${features.embeds}, buttons=${features.buttons}, polls=${features.polls}`
  );

  const engineConfig = buildListenerEngineConfig();

  const client = new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.DirectMessages,
    ],
    partials: [Partials.Channel],
  });

  // ---------------------------------------------------------------------------
  // Safe send helpers
  // ---------------------------------------------------------------------------

  /** Send a reply, falling back to channel.send() if the original message is gone */
  async function safeSend(
    message: import("discord.js").Message,
    content: import("discord.js").MessageCreateOptions | string
  ): Promise<import("discord.js").Message | null> {
    try {
      return await message.reply(
        typeof content === "string" ? { content } : content
      );
    } catch {
      try {
        if ("send" in message.channel) {
          return await message.channel.send(
            typeof content === "string" ? { content } : content
          );
        }
      } catch (sendErr) {
        console.error(
          `[sportsclaw] Failed to send to channel: ${formatListenerError(sendErr)}`
        );
      }
    }
    return null;
  }

  // ---------------------------------------------------------------------------
  // Approval buttons for gated tools (#98): the run waits for an allowed user
  // ---------------------------------------------------------------------------

  const pendingApprovals = new PendingApprovals();

  /** requestApproval for one message's run: asks in its channel, waits for an ALLOWED_USERS answer. */
  function discordApproval(message: import("discord.js").Message) {
    return async (action: string, description: string): Promise<ApprovalDecision> => {
      const text = formatApprovalPrompt(action, description, 2000, { codeBlock: true });
      const opened = text ? pendingApprovals.open(allowedUsers) : null;
      if (!text || !opened) return "deny";
      const row = new ActionRowBuilder<import("discord.js").ButtonBuilder>().addComponents(
        APPROVAL_BUTTONS.map(({ decision, label }) =>
          new ButtonBuilder()
            .setCustomId(approvalButtonId(opened.id, decision))
            .setLabel(label)
            .setStyle(decision === "deny" ? ButtonStyle.Danger : decision === "allow-once" ? ButtonStyle.Primary : ButtonStyle.Secondary)
        )
      );
      const prompt = await safeSend(message, { content: text, components: [row] });
      if (!prompt) pendingApprovals.cancel(opened.id);
      const outcome = await opened.outcome;
      await prompt?.edit({ content: describeOutcome(action, outcome), components: [] }).catch(() => {});
      return outcome.decision;
    };
  }

  // ---------------------------------------------------------------------------
  // Send generated images/videos as Discord file attachments
  // ---------------------------------------------------------------------------

  async function sendGeneratedVideos(
    engine: sportsclawEngine,
    message: import("discord.js").Message
  ): Promise<void> {
    const { AttachmentBuilder } = Discord;
    for (const vid of engine.generatedVideos) {
      const buffer = Buffer.from(vid.data, "base64");
      const attachment = new AttachmentBuilder(buffer, {
        name: `sportsclaw_generated.mp4`,
      });
      await safeSend(message, { files: [attachment] });
      // Persist locally
      saveVideoToDisk(vid.data).catch(() => {});
    }
  }

  async function sendGeneratedImages(
    engine: sportsclawEngine,
    message: import("discord.js").Message
  ): Promise<void> {
    const { AttachmentBuilder } = Discord;
    for (const img of engine.generatedImages) {
      const buffer = Buffer.from(img.data, "base64");
      const ext = img.mimeType === "image/jpeg" ? "jpg" : "png";
      const attachment = new AttachmentBuilder(buffer, {
        name: `sportsclaw_generated.${ext}`,
      });
      await safeSend(message, { files: [attachment] });
      // Persist locally
      saveImageToDisk(img.data, img.mimeType).catch(() => {});
    }
  }

  // ---------------------------------------------------------------------------
  // Build sport-aware action row from detected sport
  // ---------------------------------------------------------------------------

  function buildActionRow(contextKey: string, sport: DetectedSport, response: string, prompt: string): import("discord.js").ActionRowBuilder<import("discord.js").ButtonBuilder> | null {
    const league = detectLeague(response, prompt);
    const buttons = getFilteredButtons(sport, league);
    if (buttons.length === 0) return null;
    const row = new ActionRowBuilder<import("discord.js").ButtonBuilder>();
    for (let i = 0; i < buttons.length; i++) {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`sc_${buttons[i].action}_${contextKey}`)
          .setLabel(buttons[i].label)
          .setStyle(i === 0 ? ButtonStyle.Primary : ButtonStyle.Secondary)
      );
    }
    return row;
  }

  // ---------------------------------------------------------------------------
  // Unified response component builder — action row + persistent nav row
  // ---------------------------------------------------------------------------

  /**
   * Build all Discord ActionRows for an engine response.
   * - Prepends sport-specific action buttons (box score, stats, etc.) when the
   *   response is game-related.
   * - Always appends the sport's nav row so users can keep browsing.
   */
  function buildDiscordComponents(
    response: string,
    prompt: string,
    userId: string
  ): import("discord.js").ActionRowBuilder<import("discord.js").ButtonBuilder>[] {
    if (!features.buttons) return [];
    const sport = detectSport(response, prompt);
    const components: import("discord.js").ActionRowBuilder<import("discord.js").ButtonBuilder>[] = [];

    if (isGameRelatedResponse(response, prompt) && sport) {
      const contextKey = storeButtonContext(prompt, userId, sport);
      const actionRow = buildActionRow(contextKey, sport, response, prompt);
      if (actionRow) components.push(actionRow);
    }

    const navButtons = getSportNavRow(sport);
    const navRow = new ActionRowBuilder<import("discord.js").ButtonBuilder>();
    for (const btn of navButtons) {
      navRow.addComponents(
        new ButtonBuilder()
          .setCustomId(btn.callback)
          .setLabel(btn.label)
          .setStyle(ButtonStyle.Secondary)
      );
    }
    components.push(navRow);

    return components;
  }

  // ---------------------------------------------------------------------------
  // Sport picker menu builders
  // ---------------------------------------------------------------------------

  /**
   * Build Discord button rows for the top-level sport picker.
   * Packs all sport buttons into rows of 5 (Discord limit per row).
   */
  function buildDiscordSportPickerRows(): import("discord.js").ActionRowBuilder<import("discord.js").ButtonBuilder>[] {
    const allButtons = SPORT_MENU_ROWS.flat();
    const rows: import("discord.js").ActionRowBuilder<import("discord.js").ButtonBuilder>[] = [];
    for (let i = 0; i < allButtons.length; i += 5) {
      const rowButtons = allButtons.slice(i, i + 5);
      const row = new ActionRowBuilder<import("discord.js").ButtonBuilder>();
      rowButtons.forEach((btn) => {
        row.addComponents(
          new ButtonBuilder()
            .setCustomId(btn.callback)
            .setLabel(btn.label)
            .setStyle(ButtonStyle.Secondary)
        );
      });
      rows.push(row);
    }
    return rows;
  }

  /**
   * Build Discord button rows for a sport's quick action menu.
   * Each inner array from SPORT_QUICK_ACTION_ROWS becomes one Discord row.
   */
  function buildDiscordSportQuickRows(sport: string): import("discord.js").ActionRowBuilder<import("discord.js").ButtonBuilder>[] {
    const actionRows = SPORT_QUICK_ACTION_ROWS[sport];
    if (!actionRows) return [];
    return actionRows.map((row) => {
      const discordRow = new ActionRowBuilder<import("discord.js").ButtonBuilder>();
      row.forEach((btn, idx) => {
        discordRow.addComponents(
          new ButtonBuilder()
            .setCustomId(btn.callback)
            .setLabel(btn.label)
            .setStyle(
              btn.callback === "sc_menu"
                ? ButtonStyle.Secondary
                : idx === 0 ? ButtonStyle.Primary : ButtonStyle.Secondary
            )
        );
      });
      return discordRow;
    });
  }

  // ---------------------------------------------------------------------------
  // Poll creation for "who wins?" questions
  // ---------------------------------------------------------------------------

  async function sendPoll(
    message: import("discord.js").Message,
    team1: string,
    team2: string
  ): Promise<void> {
    try {
      if ("send" in message.channel) {
        await message.channel.send({
          poll: {
            question: { text: `Who wins? ${team1} vs ${team2}` },
            answers: [
              { text: team1 },
              { text: team2 },
            ],
            duration: 24,
            allowMultiselect: false,
          },
        } as Parameters<typeof message.channel.send>[0]);
      }
    } catch (err) {
      // Polls require the SEND_POLLS permission — degrade silently
      if (process.env.SPORTSCLAW_VERBOSE) {
        console.error(`[sportsclaw] Poll creation failed: ${formatListenerError(err)}`);
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Button interaction handler
  // ---------------------------------------------------------------------------

  client.on("interactionCreate", async (interaction) => {
    // Slash command: /menu
    if (interaction.isChatInputCommand()) {
      if (interaction.commandName === "menu") {
        await interaction.reply({
          content: "Pick a sport to get started:",
          components: buildDiscordSportPickerRows(),
        });
      }
      return;
    }

    if (!interaction.isButton()) return;

    const { customId } = interaction;
    if (!customId.startsWith("sc_")) return;

    // --- Approval buttons (#98): only an ALLOWED_USERS answer settles a request ---
    const approvalButton = parseApprovalButton(customId);
    if (approvalButton) {
      const result = pendingApprovals.answer(approvalButton.id, interaction.user.id, approvalButton.decision);
      if (result === "resolved") {
        await interaction.deferUpdate().catch(() => {});
        return;
      }
      await interaction.reply({
        content: result === "forbidden"
          ? "Only allowed users can answer this approval request."
          : "This approval request has expired.",
        ephemeral: true,
      });
      return;
    }

    // --- Sprint 2: AskUserQuestion response handling ---
    if (customId.startsWith("sc_ask_")) {
      const parts = customId.split("_");
      // Format: sc_ask_<stateKey>_<optionIndex>
      const stateKey = parts[2];
      const optionIdx = parseInt(parts[3], 10);

      const userId = `discord-${interaction.user.id}`;
      const suspended = await loadSuspendedState("discord", userId, stateKey);

      if (!suspended) {
        await interaction.reply({
          content: "This question has expired. Please ask again.",
          ephemeral: true,
        });
        return;
      }

      const selectedOption = suspended.question.options[optionIdx];
      if (!selectedOption) {
        await interaction.reply({
          content: "Invalid option. Please try again.",
          ephemeral: true,
        });
        return;
      }

      await clearSuspendedState("discord", userId, stateKey);
      await interaction.deferReply();

      try {
        const resumePrompt = `${suspended.originalPrompt}\n\n[User selected: ${selectedOption.value}]`;
        const engine = new sportsclawEngine(engineConfig);
        const response = await engine.run(resumePrompt, { userId, sessionId: userId });

        const formatted = formatTextForDiscord(response);
        const chunks = splitMessage(formatted, 2000);
        const askComponents = buildDiscordComponents(response, suspended.originalPrompt, userId);

        await interaction.editReply({
          content: chunks[0] ?? "No data available.",
          ...(chunks.length === 1 && askComponents.length > 0 ? { components: askComponents } : {}),
        });
        for (let i = 1; i < chunks.length; i++) {
          const isLast = i === chunks.length - 1;
          await interaction.followUp({
            content: chunks[i],
            ...(isLast && askComponents.length > 0 ? { components: askComponents } : {}),
          });
        }
      } catch (error: unknown) {
        const errMsg = formatListenerError(error);
        console.error(`[sportsclaw] AskUserQuestion resume error: ${errMsg}`);
        await interaction.editReply(
          "Sorry, I encountered an error processing your selection."
        );
      }
      return;
    }

    // sc_menu — navigate back to top-level sport picker
    if (customId === "sc_menu") {
      await interaction.update({
        content: "Pick a sport to get started:",
        components: buildDiscordSportPickerRows(),
      });
      return;
    }

    // sc_sport_<sport> — show quick action menu for selected sport
    if (customId.startsWith("sc_sport_")) {
      const sport = customId.slice("sc_sport_".length);
      const label = getSportDisplayName(sport);
      await interaction.update({
        content: `**${label}** — what would you like to know?`,
        components: buildDiscordSportQuickRows(sport),
      });
      return;
    }

    // sc_qa_<sport>_<action> — fire a quick action engine prompt
    if (customId.startsWith("sc_qa_")) {
      const withoutPrefix = customId.slice("sc_qa_".length);
      const idx = withoutPrefix.indexOf("_");
      if (idx < 0) return;
      const sport = withoutPrefix.slice(0, idx);
      const qaAction = withoutPrefix.slice(idx + 1);
      const followUp = getQuickActionPrompt(sport, qaAction);
      if (!followUp) return;

      await interaction.deferReply();
      const userId = `discord-${interaction.user.id}`;
      try {
        const engine = new sportsclawEngine({ ...engineConfig, skipFanProfile: true });
        const response = await engine.run(followUp, { userId, sessionId: userId });
        const formatted = formatTextForDiscord(response);
        const chunks = splitMessage(formatted, 2000);
        const qaComponents = buildDiscordComponents(response, followUp, userId);

        await interaction.editReply({
          content: chunks[0] ?? "No data available.",
          ...(chunks.length === 1 && qaComponents.length > 0 ? { components: qaComponents } : {}),
        });
        for (let i = 1; i < chunks.length; i++) {
          const isLast = i === chunks.length - 1;
          await interaction.followUp({
            content: chunks[i],
            ...(isLast && qaComponents.length > 0 ? { components: qaComponents } : {}),
          });
        }
      } catch (error: unknown) {
        const errMsg = formatListenerError(error);
        console.error(`[sportsclaw] Quick action error: ${errMsg}`);
        await interaction.editReply("Sorry, I encountered an error processing that request.");
      }
      return;
    }

    const parts = customId.split("_");
    const action = parts[1]; // boxscore | pbp | stats
    const contextKey = parts[2];

    const ctx = buttonContexts.get(contextKey);
    if (!ctx) {
      await interaction.reply({
        content: "This button has expired. Please ask your question again.",
        ephemeral: true,
      });
      return;
    }

    const followUpPrompt = getFollowUpPrompt(action, ctx.sport, ctx.prompt);
    if (!followUpPrompt) return;

    await interaction.deferReply();

    try {
      // Skip fan profile updates for button follow-ups — these are
      // data-only requests, not conversational turns.
      const engine = new sportsclawEngine({ ...engineConfig, skipFanProfile: true });
      const response = await engine.run(followUpPrompt, { userId: ctx.userId, sessionId: ctx.userId });

      const formatted = formatTextForDiscord(response);
      const chunks = splitMessage(formatted, 2000);
      const followUpComponents = buildDiscordComponents(response, followUpPrompt, ctx.userId);

      await interaction.editReply({
        content: chunks[0] ?? "No data available.",
        ...(chunks.length === 1 && followUpComponents.length > 0 ? { components: followUpComponents } : {}),
      });
      for (let i = 1; i < chunks.length; i++) {
        const isLast = i === chunks.length - 1;
        await interaction.followUp({
          content: chunks[i],
          ...(isLast && followUpComponents.length > 0 ? { components: followUpComponents } : {}),
        });
      }
    } catch (error: unknown) {
      const errMsg = formatListenerError(error);
      console.error(`[sportsclaw] Button handler error: ${errMsg}`);
      await interaction.editReply(
        "Sorry, I encountered an error processing that request."
      );
    }
  });

  // ---------------------------------------------------------------------------
  // Message handler
  // ---------------------------------------------------------------------------

  client.on("error", (err) => {
    console.error(`[sportsclaw] Discord client error: ${err.message}`);
  });

  client.once(Discord.Events.ClientReady, async () => {
    console.log(`[sportsclaw] Discord bot connected as ${client.user?.tag}`);
    console.log(
      `[sportsclaw] Listening for "${PREFIX}" commands and mentions.`
    );
    startDiscordGameAlertLoop(client, engineConfig);

    // Register /menu slash command globally
    if (client.user && process.env.DISCORD_BOT_TOKEN) {
      try {
        const rest = new REST().setToken(process.env.DISCORD_BOT_TOKEN);
        const menuCommand = new SlashCommandBuilder()
          .setName("menu")
          .setDescription("Browse sports — scores, standings, news & odds")
          .toJSON();
        await rest.put(Routes.applicationCommands(client.user.id), {
          body: [menuCommand],
        });
        console.log("[sportsclaw] Registered /menu slash command");
      } catch (err) {
        // Non-fatal — prefix commands still work
        console.error(
          `[sportsclaw] Slash command registration failed: ${formatListenerError(err)}`
        );
      }
    }

    if (process.env.SPORTSCLAW_RESTART_CHANNEL_ID) {
      const channel = client.channels.cache.get(process.env.SPORTSCLAW_RESTART_CHANNEL_ID);
      if (channel && "send" in channel && typeof channel.send === "function") {
        channel.send("✅ I'm back. New configs loaded.").catch((e) => console.error("[sportsclaw] Failed to send discord restart confirmation:", e));
      }
      delete process.env.SPORTSCLAW_RESTART_CHANNEL_ID;
    }
  });

  client.on("messageCreate", async (message) => {
    // Ignore bots
    if (message.author.bot) return;

    // Check user whitelist
    if (allowedUsers && !allowedUsers.has(message.author.id)) return;

    let prompt: string | null = null;

    // Check for prefix command
    if (message.content.startsWith(PREFIX)) {
      prompt = message.content.slice(PREFIX.length).trim();
    }

    // Check for direct mention: @sportsclaw <question>
    if (!prompt && client.user && message.mentions.has(client.user)) {
      let extracted = message.content
        .replace(new RegExp(`<@!?${client.user.id}>`, "g"), "")
        .trim();
      if (extracted.startsWith(PREFIX)) {
        extracted = extracted.slice(PREFIX.length).trim();
      }
      prompt = extracted;
    }

    if (!prompt) return;

    // "menu" — show sport picker
    if (prompt.toLowerCase() === "menu") {
      await safeSend(message, {
        content: "Pick a sport to get started:",
        components: buildDiscordSportPickerRows(),
      });
      return;
    }

    if (prompt.toLowerCase() === "restart" || prompt.toLowerCase() === "/restart" || prompt.toLowerCase() === "claw restart") {
      await message.reply("🔄 Restarting Discord daemon to apply new configurations...");
      console.log("[sportsclaw] Restart triggered via Discord chat.");
      const child = spawn(process.execPath, [process.argv[1], "restart", "discord"], {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, SPORTSCLAW_RESTART_CHANNEL_ID: message.channel.id }
      });
      child.unref();
      setTimeout(() => process.exit(0), 100);
      return;
    }

    const userId = `discord-${message.author.id}`;

    // Check for poll intent before running the engine
    if (features.polls) {
      const pollTeams = detectPollTeams(prompt);
      if (pollTeams) {
        // Run engine for analysis and also create a poll in parallel
        const typingInterval = setInterval(() => {
          message.channel.sendTyping().catch(() => {});
        }, 5_000);

        try {
          await message.channel.sendTyping();
          const pollEngine = new sportsclawEngine(engineConfig);
          const [response] = await Promise.all([
            pollEngine.run(prompt, { userId, sessionId: userId }),
            sendPoll(message, pollTeams.team1, pollTeams.team2),
          ]);

          await sendGameResponse(response, prompt, userId, message);
          await sendGeneratedImages(pollEngine, message);
          await sendGeneratedVideos(pollEngine, message);
        } catch (error: unknown) {
          const errMsg = formatListenerError(error);
          console.error(`[sportsclaw] Discord error: ${errMsg}`);
          await safeSend(message, "Sorry, I encountered an error processing your request.");
        } finally {
          clearInterval(typingInterval);
        }
        return;
      }
    }

    // Standard message handling
    const typingInterval = setInterval(() => {
      message.channel.sendTyping().catch(() => {});
    }, 5_000);

    try {
      await message.channel.sendTyping();
      const engine = new sportsclawEngine(engineConfig);
      const response = await engine.run(prompt, {
        userId,
        sessionId: userId,
        platform: "discord",
        chatId: String(message.channel.id),
        requestApproval: discordApproval(message),
      });

      await sendGameResponse(response, prompt, userId, message);
      await sendGeneratedImages(engine, message);
      await sendGeneratedVideos(engine, message);
    } catch (error: unknown) {
      // Sprint 2: AskUserQuestion — render options as Discord buttons
      if (error instanceof AskUserQuestionHalt) {
        const q = error.question;

        // Build a button row from the question options
        const stateKey = Math.random().toString(36).slice(2, 9);
        const askRow = new ActionRowBuilder<import("discord.js").ButtonBuilder>();
        for (let i = 0; i < q.options.length; i++) {
          askRow.addComponents(
            new ButtonBuilder()
              .setCustomId(`sc_ask_${stateKey}_${i}`)
              .setLabel(q.options[i].label)
              .setStyle(i === 0 ? ButtonStyle.Primary : ButtonStyle.Secondary)
          );
        }

        // Persist state keyed by stateKey so concurrent questions don't collide
        await saveSuspendedState(
          {
            platform: "discord",
            userId,
            question: q,
            createdAt: new Date().toISOString(),
            originalPrompt: prompt,
          },
          stateKey
        );

        await safeSend(message, {
          content: q.prompt,
          components: [askRow],
        });
        return;
      }

      const errMsg = formatListenerError(error);
      console.error(`[sportsclaw] Discord error: ${errMsg}`);
      await safeSend(
        message,
        "Sorry, I encountered an error processing your request."
      );
    } finally {
      clearInterval(typingInterval);
    }
  });

  // ---------------------------------------------------------------------------
  // Unified response sender (embed + optional buttons)
  // ---------------------------------------------------------------------------

  async function sendGameResponse(
    response: string,
    prompt: string,
    userId: string,
    message: import("discord.js").Message
  ): Promise<void> {
    const formatted = formatTextForDiscord(response);
    const chunks = splitMessage(formatted, 2000);

    const components = buildDiscordComponents(response, prompt, userId);

    for (let i = 0; i < chunks.length; i++) {
      const isLast = i === chunks.length - 1;
      const options: import("discord.js").MessageCreateOptions = { content: chunks[i] };
      if (isLast && components.length > 0) options.components = components;
      await safeSend(message, options);
    }
  }

  // ---------------------------------------------------------------------------
  // Login
  // ---------------------------------------------------------------------------

  try {
    await client.login(process.env.DISCORD_BOT_TOKEN);
  } catch (err: unknown) {
    const msg = formatListenerError(err);
    if (msg.includes("disallowed intents")) {
      console.error("[sportsclaw] Error: Discord rejected the connection due to disallowed intents.");
      console.error("");
      console.error("The Message Content Intent must be enabled in the Discord Developer Portal:");
      console.error("  1. Go to https://discord.com/developers/applications");
      console.error("  2. Select your bot → Bot tab");
      console.error("  3. Enable 'Message Content Intent' under Privileged Gateway Intents");
      console.error("  4. Save and retry: sportsclaw listen discord");
      process.exit(1);
    }
    if (msg.includes("TOKEN_INVALID") || msg.includes("invalid token")) {
      console.error("[sportsclaw] Error: Invalid Discord bot token.");
      console.error("Update it with: sportsclaw config");
      console.error("Or set the DISCORD_BOT_TOKEN environment variable.");
      process.exit(1);
    }
    throw err;
  }
}
