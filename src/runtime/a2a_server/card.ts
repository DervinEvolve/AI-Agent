import { canonicalCardDigest } from '../a2a/canonical';
import type { FrozenA2AServerConfig } from './config';

/**
 * Host-authored Agent Card for A2A v1.0.0.
 * protocolVersion is Major.Minor "1.0", independent of the A2A-Version header
 * literal (also "1.0" when a client sends it; omitted header means 0.3).
 * securityRequirements use schemes.{name}.list. No secrets, prompts, or tool inventory.
 * stateTransitionHistory is not a v1.0.0 AgentCapabilities field and is omitted.
 */
export interface AgentCardDocument {
  protocolVersion: '1.0';
  name: string;
  description: string;
  version: string;
  supportedInterfaces: {
    url: string;
    protocolBinding: 'JSONRPC';
    protocolVersion: '1.0';
  }[];
  capabilities: {
    streaming: false;
    pushNotifications: false;
  };
  defaultInputModes: ['text/plain'];
  defaultOutputModes: ['text/plain'];
  skills: { id: string; name: string; description: string; tags: string[] }[];
  securitySchemes: {
    bearer: { type: 'http'; scheme: 'Bearer' };
  };
  securityRequirements: { schemes: { bearer: { list: string[] } } }[];
}

export function buildAgentCard(
  config: FrozenA2AServerConfig,
  rpcUrl: string,
  skills: { id: string; name: string; description: string }[] = [],
): AgentCardDocument {
  return {
    protocolVersion: '1.0',
    name: config.agentName,
    description: config.agentDescription,
    version: '0.0.0',
    supportedInterfaces: [
      { url: rpcUrl, protocolBinding: 'JSONRPC', protocolVersion: '1.0' },
    ],
    capabilities: { streaming: false, pushNotifications: false },
    defaultInputModes: ['text/plain'],
    defaultOutputModes: ['text/plain'],
    skills: skills.map((skill) => ({ ...skill, tags: [] })),
    securitySchemes: { bearer: { type: 'http', scheme: 'Bearer' } },
    securityRequirements: [{ schemes: { bearer: { list: [] } } }],
  };
}

export function digestAgentCard(card: AgentCardDocument): string {
  return canonicalCardDigest(card);
}
