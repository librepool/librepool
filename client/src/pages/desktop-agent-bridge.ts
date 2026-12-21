import type { AgentSetupBridge } from '../../../shared/agent-setup'

export function desktopAgentBridge() {
  return (window as Window & { __LIBREPOOL_AGENT_SETUP__?: AgentSetupBridge }).__LIBREPOOL_AGENT_SETUP__
}
