import { SOCKET_NAME } from "./constants.js";
import { injectPlayerButtons } from "./players/player-list.js";
import { registerSettings } from "./settings.js";
import { mountGlobalStyles } from "./styles/mount-global.js";
import { onCreateChatMessage, onPreCreateChatMessage, onSocketMessage } from "./tracker/tracker.js";

Hooks.once("init", () => {
  registerSettings();
  mountGlobalStyles();
});

Hooks.once("ready", () => {
  // Players' streak announcements are posted by the active GM
  game.socket?.on(SOCKET_NAME, (data: unknown, senderId: string) => onSocketMessage(data, senderId));
});

// Before this client creates a chat message, mark the message as created here
Hooks.on("preCreateChatMessage", (_message, _data, options) => {
  onPreCreateChatMessage(options);
});

// Whenever a chat message is created, record its d20 rolls if they count and this client created it
Hooks.on("createChatMessage", (message, options, userId) => onCreateChatMessage(message, options, userId));

// Add the Roll Tracker buttons to the player list
Hooks.on("renderPlayers", (_app, element) => injectPlayerButtons(element));
