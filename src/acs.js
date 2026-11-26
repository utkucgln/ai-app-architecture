import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { CommunicationIdentityClient } from '@azure/communication-identity';
import { ChatClient } from '@azure/communication-chat';
import { AzureCommunicationTokenCredential } from '@azure/communication-common';
import { DefaultAzureCredential } from '@azure/identity';
import { ROOT } from './config.js';

const STATE_FILE = path.join(ROOT, '.state', 'acs-identities.json');

/**
 * Each persona gets a stable ACS identity (persisted locally) and a fresh voip+chat token
 * so it can join the Teams meeting and its chat as its own participant.
 */
export async function issuePersonaTokens(endpoint, personas, { credential = new DefaultAzureCredential() } = {}) {
  const client = new CommunicationIdentityClient(endpoint, credential);
  const state = existsSync(STATE_FILE) ? JSON.parse(readFileSync(STATE_FILE, 'utf8')) : {};
  const tokens = {};
  for (const persona of personas) {
    if (!state[persona.id]) {
      const user = await client.createUser();
      state[persona.id] = user.communicationUserId;
    }
    const user = { communicationUserId: state[persona.id] };
    const { token, expiresOn } = await client.getToken(user, ['voip', 'chat']);
    tokens[persona.id] = { userId: user.communicationUserId, token, expiresOn };
  }
  mkdirSync(path.dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(state, null, 2));
  return tokens;
}

/**
 * Teams meetings bring their own chat thread. ACS group calls (used for testing without Teams)
 * don't, so create a plain ACS chat thread with all personas as members.
 */
export async function createGroupChat(endpoint, personas, tokens, topic) {
  const owner = personas[0];
  const client = new ChatClient(endpoint, new AzureCommunicationTokenCredential(tokens[owner.id].token));
  const { chatThread } = await client.createChatThread({ topic }, {
    participants: personas.map((p) => ({ id: { communicationUserId: tokens[p.id].userId }, displayName: p.displayName })),
  });
  const thread = client.getChatThreadClient(chatThread.id);
  return {
    threadId: chatThread.id,
    addParticipant: (communicationUserId, displayName) => thread.addParticipants({ participants: [{ id: { communicationUserId }, displayName }] }),
  };
}
