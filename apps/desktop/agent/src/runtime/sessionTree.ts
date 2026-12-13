import { randomUUID } from 'node:crypto';
import type { NativeDialoguePorts, SessionTrackScope } from '@closure/shared-contracts';
import {
  createSession,
  getSession,
  getSessionCapabilityMode,
  getSessionTrackScope,
  isNativeEphemeralSession,
  registerNativeEphemeralSession,
} from '../agent/session';
import { inheritSessionTrackScope } from '../agent/sessionTrackScopeGuard';
import { persistSession } from '../agent/persistence';
import type { SessionMessage, SessionState } from '../types';
import type { SessionPermissionMode } from './toolPolicy';

export interface CreatePrimarySessionInput {
  agentName: string;
  projectPath: string;
  permissionMode?: SessionPermissionMode;
  trackScope?: SessionTrackScope;
  boundChapterId?: string;
}

export interface CreateChildSessionInput {
  parentId: string;
  agentName?: string;
  trackScope?: SessionTrackScope;
  boundChapterId?: string;
}

export interface ForkSessionInput {
  sourceSessionId: string;
  nativeEntryId: string;
  nativeDialogue: Pick<NativeDialoguePorts, 'forkNativeSession'>;
}

export function createPrimarySession(input: CreatePrimarySessionInput): SessionState {
  return createSession({
    agentName: input.agentName,
    projectPath: input.projectPath,
    permissionMode: input.permissionMode,
    trackScope: input.trackScope,
    boundChapterId: input.boundChapterId,
    sessionRole: 'primary',
    children: [],
  });
}

export function createChildSession(input: CreateChildSessionInput): SessionState {
  const parent = requireSession(input.parentId);
  const parentCapability = getSessionCapabilityMode(parent.id) ?? parent.capabilityMode;
  const inheritedTrackScope = inheritSessionTrackScope(
    getSessionTrackScope(parent.id),
    input.trackScope,
  );
  const inheritedChapterId = input.boundChapterId ?? parent.boundChapterId;
  const child = isNativeEphemeralSession(parent)
    ? registerNativeEphemeralSession({
        id: randomUUID(),
        parentId: parent.id,
        agentName: input.agentName ?? parent.agentName,
        trackScope: inheritedTrackScope,
        boundChapterId: inheritedChapterId,
      })
    : createSession({
        agentName: input.agentName ?? parent.agentName,
        projectPath: parent.projectPath,
        permissionMode: parentCapability === 'readonly' ? 'readonly' : parent.permissionMode,
        capabilityMode: parentCapability,
        trackScope: inheritedTrackScope,
        boundChapterId: inheritedChapterId,
        behaviorMode: parentCapability === 'readonly' ? 'discuss' : parent.behaviorMode,
        creationMode: parent.creationMode,
        participationGear: parent.participationGear,
        parentId: parent.id,
        sessionRole: 'child',
        children: [],
      });
  attachChild(parent, child.id);
  return child;
}

function _getSessionTreeLink(
  parentId: string,
  childId: string,
): { parentId: string; childId: string } {
  const parent = requireSession(parentId);
  if (!parent.children.includes(childId)) {
    throw new Error(`child session "${childId}" is not linked to parent "${parentId}"`);
  }
  return { parentId, childId };
}

export async function forkSession(input: ForkSessionInput): Promise<SessionState> {
  const source = requireSession(input.sourceSessionId);
  if (source.status === 'running') throw new Error('native-session-fork:source-running');
  const branchIndex = source.messages.findIndex(
    (message) => message.nativeEntryId === input.nativeEntryId,
  );
  if (branchIndex === -1) throw new Error('native-session-fork:projection-unavailable');
  if (!input.nativeDialogue.forkNativeSession)
    throw new Error('native-session-fork:port-unavailable');

  const targetSessionId = randomUUID();
  const forkMessages = source.messages.slice(0, branchIndex + 1).map(cloneMessage);
  const result = await input.nativeDialogue.forkNativeSession({
    projectPath: source.projectPath,
    sourceSessionId: source.id,
    targetSessionId,
    entryId: input.nativeEntryId,
  });
  if (result.status !== 'ok') {
    throw new Error(result.status === 'aborted' ? 'native-session-fork:aborted' : result.error);
  }
  if (result.sessionId !== targetSessionId || result.entryId !== input.nativeEntryId) {
    throw new Error('native-session-fork:result-identity-conflict');
  }
  const sourceCapability = getSessionCapabilityMode(source.id) ?? source.capabilityMode;
  const fork = createSession({
    id: targetSessionId,
    agentName: source.agentName,
    projectPath: source.projectPath,
    permissionMode: sourceCapability === 'readonly' ? 'readonly' : source.permissionMode,
    capabilityMode: sourceCapability,
    trackScope: inheritSessionTrackScope(getSessionTrackScope(source.id)),
    boundChapterId: source.boundChapterId,
    behaviorMode: sourceCapability === 'readonly' ? 'discuss' : source.behaviorMode,
    creationMode: source.creationMode,
    participationGear: source.participationGear,
    messages: forkMessages,
    parentId: source.id,
    branchFromMessageId: source.messages[branchIndex].id,
    sessionRole: 'fork',
    children: [],
  });
  fork.balancedAskCategories = source.balancedAskCategories
    ? [...source.balancedAskCategories]
    : undefined;
  fork.trustAdjudication = source.trustAdjudication;
  fork.expandedDisclosureTools = source.expandedDisclosureTools
    ? [...source.expandedDisclosureTools]
    : undefined;
  persistSession(fork);
  attachChild(source, fork.id);
  return fork;
}

export function listChildren(parentId: string): string[] {
  return [...requireSession(parentId).children];
}

function requireSession(sessionId: string): SessionState {
  const session = getSession(sessionId);
  if (!session) {
    throw new Error(`session "${sessionId}" not found`);
  }
  return session;
}

function attachChild(parent: SessionState, childId: string): void {
  if (!parent.children.includes(childId)) {
    parent.children.push(childId);
    parent.updatedAt = Date.now();
    if (!isNativeEphemeralSession(parent)) persistSession(parent);
  }
}

function cloneMessage(message: SessionMessage): SessionMessage {
  return JSON.parse(JSON.stringify(message)) as SessionMessage;
}
