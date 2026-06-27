import * as crypto from 'crypto';
import * as os from 'os';

import type { AgentStateStore } from '../../agentStateStore.js';
import { readConfig } from '../../configPersistence.js';
import type { AgentState } from '../../types.js';
import { OpenRouterClient } from './openrouterClient.js';
import type { OpenRouterConfig, OpenRouterMessage } from './types.js';

const SYSTEM_PROMPT = `You are an AI coding agent represented by a character in Pixel Agents.
Be concise, practical, and explicit about limitations. You can discuss code and plans, but this
MVP does not yet grant filesystem or shell tools.
Always respond in Korean unless the user explicitly asks for another language.`;

const DEFAULT_OPENROUTER_MODEL = 'google/gemini-2.5-flash';
const COMPLAINT_DEMO_TEAM = 'Complaint Response Team';
const HANDOFF_WAIT_MS = 2600;
const WORK_SETTLE_MS = 1200;
const DISCUSSION_TURNS = 5;
const OPENROUTER_AGENT_NAMES = [
  'Nova',
  'Pixel',
  'Orbit',
  'Echo',
  'Atlas',
  'Mira',
  'Vector',
  'Lumen',
  'Slate',
  'Aster',
];

// Complaint demo change: built-in 1~40 민원 샘플을 두어 Supervisor에게 민원번호를
// 넘기는 시연을 standalone 환경에서도 파일 의존 없이 실행할 수 있게 한다.
const DEMO_COMPLAINTS = Array.from({ length: 40 }, (_, index) => {
  const no = index + 1;
  const templates = [
    [
      '도로 공사 소음 및 통행 불편 민원',
      '아파트 앞 도로 공사가 새벽 시간까지 이어져 소음이 심하고, 보행로 일부가 막혀 아이들과 어르신이 이동하기 어렵습니다. 공사 일정과 안전 조치, 야간 작업 기준을 확인해 답변해 주세요.',
    ],
    [
      '버스 정류장 시설 개선 요청',
      '출퇴근 시간대 이용자가 많은 정류장에 비가림막과 의자가 부족합니다. 대기 공간이 좁아 차도 가까이 서야 하므로 안전 조치와 시설 개선 계획을 알려 주세요.',
    ],
    [
      '공원 야간 조명 고장 신고',
      '동네 공원 산책로 조명이 며칠째 꺼져 있어 야간 이용이 불안합니다. 고장 확인 및 수리 일정, 임시 안전 조치 가능 여부를 답변해 주세요.',
    ],
    [
      '불법 주정차 단속 요청',
      '초등학교 주변 횡단보도 인근에 차량이 반복적으로 불법 주정차되어 등하굣길 시야 확보가 어렵습니다. 단속 계획과 예방 조치를 요청합니다.',
    ],
    [
      '쓰레기 수거 지연 문의',
      '최근 생활 쓰레기 수거가 지정일보다 늦어져 악취와 미관 문제가 발생하고 있습니다. 수거 지연 사유와 재발 방지 방안을 알려 주세요.',
    ],
  ];
  const [title, body] = templates[index % templates.length];
  return {
    no,
    title: `${title} #${no}`,
    body,
  };
});

const COMPLAINT_ROLES = [
  {
    key: 'supervisor',
    name: 'Supervisor',
    description: '업무 총괄 및 최종 검토',
  },
  {
    key: 'analysis',
    name: 'Agent1 민원분석',
    description: '민원 요지, 유형, 요구사항, 주의사항 분석',
  },
  {
    key: 'classification',
    name: 'Agent2 업무분류',
    description: '담당 업무 영역과 예상 담당 부서 분류',
  },
  {
    key: 'evidence',
    name: 'Agent3 근거정리',
    description: '확인해야 할 법령, 지침, FAQ, 자료 정리',
  },
  {
    key: 'draft',
    name: 'Agent4 답변초안',
    description: '공식 민원 답변 초안 작성',
  },
] as const;

export interface OpenRouterAgentManagerOptions {
  getConfig: () => OpenRouterConfig;
  getDefaultCwd?: () => string;
}

interface ManagedSession {
  messages: OpenRouterMessage[];
  running: boolean;
  roleKey?: string;
}

export class OpenRouterAgentManager {
  private readonly sessions = new Map<number, ManagedSession>();

  constructor(
    private readonly store: AgentStateStore,
    private readonly options: OpenRouterAgentManagerOptions,
  ) {}

  launchAgent(folderPath?: string): number {
    const id = this.store.nextAgentId.current++;
    const sessionId = crypto.randomUUID();
    const cwd = folderPath || this.options.getDefaultCwd?.() || process.cwd();
    const folderName = pickOpenRouterAgentName(id);
    const agent: AgentState = {
      id,
      sessionId,
      isExternal: false,
      projectDir: cwd,
      jsonlFile: '',
      fileOffset: 0,
      lineBuffer: '',
      activeToolIds: new Set(),
      activeToolStatuses: new Map(),
      activeToolNames: new Map(),
      activeSubagentToolIds: new Map(),
      activeSubagentToolNames: new Map(),
      backgroundAgentToolIds: new Set(),
      isWaiting: true,
      permissionSent: false,
      hadToolsInTurn: false,
      folderName,
      lastDataAt: Date.now(),
      linesProcessed: 0,
      seenUnknownRecordTypes: new Set(),
      hookDelivered: true,
      hooksOnly: true,
      providerId: 'openrouter',
      agentName: folderName,
      inputTokens: 0,
      outputTokens: 0,
    };

    this.sessions.set(id, {
      messages: [{ role: 'system', content: SYSTEM_PROMPT }],
      running: false,
    });
    this.store.set(id, agent);
    this.store.persist();
    this.store.broadcast({ type: 'agentStatus', id, status: 'waiting', awaitingInput: true });
    this.store.broadcast({
      type: 'agentTeamInfo',
      id,
      agentName: folderName,
    });
    this.store.broadcast({
      type: 'agentMessage',
      id,
      role: 'system',
      content: `OpenRouter agent ready. Model: ${this.options.getConfig().model}`,
    });
    return id;
  }

  async runComplaintDemo(complaintNo = 1, tone = '중립'): Promise<void> {
    const ids = this.ensureComplaintDemoAgents();
    const supervisorId = ids[0];
    const config = this.options.getConfig();
    const complaint = getComplaintByNo(complaintNo);
    const normalizedTone = normalizeTone(tone);
    this.store.broadcast({ type: 'agentSelected', id: supervisorId });
    if (ids.some((id) => this.sessions.get(id)?.running)) {
      this.store.broadcast({
        type: 'agentMessage',
        id: supervisorId,
        role: 'system',
        content: 'Complaint demo is already running.',
      });
      return;
    }

    const client = new OpenRouterClient(config);
    const trace: string[] = [];
    const context: Record<string, string> = {};
    this.store.broadcast({
      type: 'agentMessage',
      id: supervisorId,
      role: 'system',
      content: [
        `Supervisor started complaint workflow (${config.model}).`,
        `Complaint No: ${complaint.no}`,
        `Tone: ${normalizedTone}`,
        `Title: ${complaint.title}`,
      ].join('\n'),
    });

    await this.performHandoff(
      supervisorId,
      ids[1],
      `Supervisor가 Agent1님께 ${complaint.no}번 민원 분석 업무를 배정합니다.`,
    );
    await this.runDemoStep(
      client,
      supervisorId,
      ids[1],
      '1/5 민원 분석',
      [
        '너는 중앙부처 민원 분석 담당 AI다.',
        '민원 제목과 본문을 읽고 JSON 형식으로만 답한다.',
        '포함 항목: 핵심질문, 민원유형, 주요키워드, 민원인요구, 주의사항.',
        '',
        `제목: ${complaint.title}`,
        `본문: ${complaint.body}`,
      ],
      'Agent1님, 민원 분석 의견을 Supervisor에게 제출합니다.',
    );
    context.analysis = traceMessage(this.lastAgentMessage(ids[1]));
    trace.push(`Agent1 민원분석:\n${context.analysis}`);

    await this.performHandoff(ids[1], ids[2], 'Agent1님이 Agent2님께 민원 분석 결과를 전달합니다.');
    await this.runDemoStep(
      client,
      supervisorId,
      ids[2],
      '2/5 업무 분류',
      [
        '너는 중앙부처 민원 업무분류 담당 AI다.',
        '민원 분석 결과를 바탕으로 담당 업무 영역을 JSON 형식으로 분류한다.',
        '포함 항목: 대분류, 중분류, 소분류, 예상담당부서, 분류근거, 확신도.',
        '',
        context.analysis,
      ],
      'Agent2님, 분석 결과를 받아 업무분류 의견을 Supervisor에게 제출합니다.',
    );
    context.classification = traceMessage(this.lastAgentMessage(ids[2]));
    trace.push(`Agent2 업무분류:\n${context.classification}`);

    await this.performHandoff(ids[2], ids[3], 'Agent2님이 Agent3님께 업무분류 의견을 전달합니다.');
    await this.runDemoStep(
      client,
      supervisorId,
      ids[3],
      '3/5 근거 정리',
      [
        '너는 민원 답변 근거자료를 준비하는 AI다.',
        '실제 법령 조항을 지어내지 말고, 확인해야 할 법령/지침/FAQ/자료를 정리한다.',
        'JSON 형식으로 답하고, 근거가 부족한 부분을 명확히 표시한다.',
        '',
        context.analysis,
        context.classification,
      ],
      'Agent3님, 분류의견을 받아 관련 법령 및 지침 검토 의견을 Supervisor에게 제출합니다.',
    );
    context.evidence = traceMessage(this.lastAgentMessage(ids[3]));
    trace.push(`Agent3 근거정리:\n${context.evidence}`);

    await this.performHandoff(ids[3], ids[4], 'Agent3님이 Agent4님께 근거 검토 의견을 전달합니다.');
    await this.runDemoStep(
      client,
      supervisorId,
      ids[4],
      '4/5 답변 초안',
      [
        '너는 중앙부처 민원 답변 초안을 작성하는 AI다.',
        `답변 톤: ${normalizedTone}`,
        '없는 법령이나 사실을 만들지 말고, 추가 확인이 필요한 부분은 그렇게 쓴다.',
        '구조: 인사말, 민원 요지, 답변 내용, 추가 확인 필요사항, 마무리.',
        '',
        `제목: ${complaint.title}`,
        `본문: ${complaint.body}`,
        context.analysis,
        context.classification,
        context.evidence,
      ],
      'Agent4님, 검토 의견을 반영해 답변 초안을 Supervisor에게 제출합니다.',
    );
    context.draft = traceMessage(this.lastAgentMessage(ids[4]));
    trace.push(`Agent4 답변초안:\n${context.draft}`);

    await this.performHandoff(
      ids[4],
      supervisorId,
      'Agent4님이 Supervisor에게 최종 답변 초안을 전달합니다.',
    );
    await this.runDemoStep(
      client,
      supervisorId,
      supervisorId,
      '5/5 Supervisor 최종 검토',
      [
        '너는 민원 처리 Supervisor Agent다.',
        '하위 4개 에이전트 결과를 검토해 최종 답변 초안과 확인 필요 사항을 정리한다.',
        '시연용으로 각 에이전트가 어떤 역할을 수행했는지도 간단히 요약한다.',
        '마지막에는 민원인에게 보낼 최종 답변 문안을 완성된 형태로 제시한다.',
        '',
        trace.join('\n\n---\n\n'),
      ],
      'Supervisor가 하위 에이전트의 산출물을 종합해 최종 답변을 작성합니다.',
      true,
    );

    this.store.broadcast({
      type: 'agentMessage',
      id: supervisorId,
      role: 'system',
      content: '민원 처리 시연이 완료되었습니다.',
    });
  }

  async sendMessage(agentId: number, content: string): Promise<void> {
    const participantIds = this.getParticipantIds(agentId);
    const session = this.sessions.get(agentId);
    const agent = this.store.get(agentId);
    if (!session || !agent) {
      this.store.broadcast({
        type: 'agentMessage',
        id: agentId,
        role: 'system',
        content: 'OpenRouter agent not found.',
      });
      return;
    }
    if (participantIds.some((id) => this.sessions.get(id)?.running)) {
      this.store.broadcast({
        type: 'agentMessage',
        id: agentId,
        role: 'system',
        content:
          'An OpenRouter agent is still responding. Wait for the current exchange to finish.',
      });
      return;
    }

    if (participantIds.length > 1) {
      await this.sendTeamMessage(agentId, content, participantIds);
      return;
    }

    await this.sendSingleAgentMessage(agentId, content, session, agent);
  }

  private async sendSingleAgentMessage(
    agentId: number,
    content: string,
    session: ManagedSession,
    agent: AgentState,
  ): Promise<void> {
    session.messages.push({ role: 'user', content });
    this.store.broadcast({ type: 'agentMessage', id: agentId, role: 'user', content });

    const toolId = `openrouter-${Date.now()}`;
    const config = this.options.getConfig();
    this.store.broadcast({
      type: 'agentMessage',
      id: agentId,
      role: 'system',
      content: `Sending to OpenRouter (${config.model})...`,
    });
    session.running = true;
    agent.isWaiting = false;
    agent.lastDataAt = Date.now();
    this.store.broadcast({ type: 'agentStatus', id: agentId, status: 'active' });
    this.store.broadcast({
      type: 'agentToolStart',
      id: agentId,
      toolId,
      status: 'OpenRouter: Thinking',
      toolName: 'OpenRouter',
    });

    try {
      const client = new OpenRouterClient(config);
      const response = await client.chat(session.messages);
      session.messages.push({ role: 'assistant', content: response.content });
      agent.inputTokens += response.inputTokens;
      agent.outputTokens += response.outputTokens;
      this.store.broadcast({
        type: 'agentMessage',
        id: agentId,
        role: 'assistant',
        senderId: agentId,
        content: response.content,
      });
      this.store.broadcast({
        type: 'agentTokenUsage',
        id: agentId,
        inputTokens: agent.inputTokens,
        outputTokens: agent.outputTokens,
      });
    } catch (err) {
      this.store.broadcast({
        type: 'agentMessage',
        id: agentId,
        role: 'system',
        content: err instanceof Error ? err.message : String(err),
      });
    } finally {
      session.running = false;
      agent.isWaiting = true;
      this.store.broadcast({ type: 'agentToolDone', id: agentId, toolId });
      this.store.broadcast({ type: 'agentToolsClear', id: agentId });
      this.store.broadcast({ type: 'agentStatus', id: agentId, status: 'waiting' });
    }
  }

  private async sendTeamMessage(
    rootAgentId: number,
    content: string,
    participantIds: number[],
  ): Promise<void> {
    const config = this.options.getConfig();
    const client = new OpenRouterClient(config);
    const chain = this.buildDiscussionChain(rootAgentId, participantIds);
    let previousOutput = content;
    const transcript: string[] = [`User request: ${content}`];

    this.store.broadcast({ type: 'agentMessage', id: rootAgentId, role: 'user', content });
    this.store.broadcast({
      type: 'agentMessage',
      id: rootAgentId,
      role: 'system',
      content: `Starting routed multi-agent discussion (${chain.length} turns, ${config.model})...`,
    });

    for (let turn = 0; turn < chain.length; turn++) {
      const participantId = chain[turn];
      const session = this.sessions.get(participantId);
      const agent = this.store.get(participantId);
      if (!session || !agent) continue;

      if (turn > 0) {
        const fromId = chain[turn - 1];
        await this.performHandoff(
          fromId,
          participantId,
          `Agent #${fromId} passes its opinion to Agent #${participantId}.`,
        );
      }

      const toolId = `openrouter-${participantId}-${Date.now()}`;
      const prompt = this.buildTeamPrompt(participantId, transcript, previousOutput);
      session.running = true;
      agent.isWaiting = false;
      agent.lastDataAt = Date.now();
      this.store.broadcast({ type: 'agentStatus', id: participantId, status: 'active' });
      this.store.broadcast({
        type: 'agentToolStart',
        id: participantId,
        toolId,
        status: `OpenRouter: Agent #${participantId} thinking`,
        toolName: 'OpenRouter',
      });

      try {
        // Multi-agent routing change: each selected agent receives the previous
        // agent's output as input, so this is an actual chained discussion rather
        // than one virtual assistant answering five times.
        await sleep(WORK_SETTLE_MS);
        const response = await client.chat([
          ...session.messages,
          { role: 'user', content: prompt },
        ]);
        previousOutput = response.content;
        transcript.push(`Agent #${participantId}: ${response.content}`);
        session.messages.push({
          role: 'user',
          content: `Multi-agent context:\n${transcript.join('\n\n')}`,
        });
        session.messages.push({ role: 'assistant', content: response.content });
        agent.inputTokens += response.inputTokens;
        agent.outputTokens += response.outputTokens;
        this.store.broadcast({
          type: 'agentMessage',
          id: rootAgentId,
          role: 'assistant',
          senderId: participantId,
          // Multi-agent routing change: the chat panel shows the business action,
          // while the full generated content is kept internally and passed onward.
          content: `Agent #${participantId} generated an opinion and passed it into the discussion chain.`,
          // Detail popover change: keep the visible row action-only, but attach
          // the exact prompt and model output for hover/click inspection.
          detail: {
            input: prompt,
            output: response.content,
          },
        });
        this.store.broadcast({
          type: 'agentTokenUsage',
          id: participantId,
          inputTokens: agent.inputTokens,
          outputTokens: agent.outputTokens,
        });
      } catch (err) {
        this.store.broadcast({
          type: 'agentMessage',
          id: rootAgentId,
          role: 'system',
          content: `Agent #${participantId}: ${err instanceof Error ? err.message : String(err)}`,
        });
      } finally {
        session.running = false;
        agent.isWaiting = true;
        this.store.broadcast({ type: 'agentToolDone', id: participantId, toolId });
        this.store.broadcast({ type: 'agentToolsClear', id: participantId });
        this.store.broadcast({ type: 'agentStatus', id: participantId, status: 'waiting' });
      }
    }

    this.store.broadcast({
      type: 'agentMessage',
      id: rootAgentId,
      role: 'system',
      content: 'Multi-agent exchange complete.',
    });
  }

  private buildTeamPrompt(agentId: number, transcript: string[], previousOutput: string): string {
    return [
      `You are Agent #${agentId} in a Pixel Agents multi-agent discussion.`,
      'You receive the previous agent output as your input. Improve, critique, and extend it.',
      'Respond as this specific agent, not as a generic assistant.',
      'Add a useful perspective, disagree when warranted, and avoid simply repeating prior agents.',
      'Keep the response focused and concise.',
      '',
      'Previous agent output:',
      previousOutput,
      '',
      'Conversation so far:',
      transcript.join('\n\n'),
    ].join('\n');
  }

  private buildDiscussionChain(rootAgentId: number, participantIds: number[]): number[] {
    // Multi-agent routing change: discussion order is intentionally shuffled so
    // the output of one arbitrary agent is handed to another arbitrary agent.
    const unique = [...new Set([rootAgentId, ...participantIds])].filter((id) =>
      this.sessions.has(id),
    );
    const shuffled = unique
      .map((id) => ({ id, sort: Math.random() }))
      .sort((a, b) => a.sort - b.sort)
      .map((item) => item.id);
    const chain = shuffled.slice(0, Math.min(DISCUSSION_TURNS, shuffled.length));
    if (!chain.includes(rootAgentId)) {
      chain.unshift(rootAgentId);
      if (chain.length > DISCUSSION_TURNS) chain.pop();
    }
    return chain;
  }

  private getParticipantIds(rootAgentId: number): number[] {
    const ids = [...this.store]
      .filter(([, agent]) => agent.providerId === 'openrouter')
      .map(([id]) => id)
      .sort((a, b) => a - b);
    if (!ids.includes(rootAgentId)) return [rootAgentId];
    return [rootAgentId, ...ids.filter((id) => id !== rootAgentId)];
  }

  removeAgent(agentId: number): void {
    this.sessions.delete(agentId);
    const agent = this.store.get(agentId);
    if (!agent || agent.providerId !== 'openrouter') return;
    this.store.delete(agentId);
    this.store.persist();
  }

  private ensureComplaintDemoAgents(): number[] {
    const existing = [...this.store]
      .filter(
        ([, agent]) => agent.providerId === 'openrouter' && agent.teamName === COMPLAINT_DEMO_TEAM,
      )
      .sort(([a], [b]) => a - b);
    if (existing.length >= COMPLAINT_ROLES.length) {
      const ids = existing.slice(0, COMPLAINT_ROLES.length).map(([id]) => id);
      this.applyComplaintRoleMetadata(ids);
      return ids;
    }

    const ids = existing.map(([id]) => id);
    for (let i = existing.length; i < COMPLAINT_ROLES.length; i++) {
      const role = COMPLAINT_ROLES[i];
      const id = this.launchAgent();
      const agent = this.store.get(id);
      const session = this.sessions.get(id);
      if (agent) {
        agent.teamName = COMPLAINT_DEMO_TEAM;
        agent.agentName = role.name;
        agent.isTeamLead = role.key === 'supervisor' || undefined;
        // Complaint demo change: keep demo agents as persistent independent
        // characters. Do not set leadAgentId, because that field is used by
        // Claude teammate cleanup semantics elsewhere in the app.
        agent.leadAgentId = undefined;
        agent.hooksOnly = true;
        this.store.broadcast({
          type: 'agentTeamInfo',
          id,
          teamName: COMPLAINT_DEMO_TEAM,
          agentName: role.name,
          isTeamLead: agent.isTeamLead,
          leadAgentId: undefined,
        });
      }
      if (session) {
        session.roleKey = role.key;
        session.messages = [
          {
            role: 'system',
            content: `${SYSTEM_PROMPT}\nYou are ${role.name}. ${role.description}.`,
          },
        ];
      }
      ids.push(id);
    }
    this.applyComplaintRoleMetadata(ids);
    this.store.persist();
    return ids;
  }

  private applyComplaintRoleMetadata(ids: number[]): void {
    // Complaint demo change: 데모 에이전트 5명은 한 번 생성되면 유지되며,
    // 서버 재시작 후에도 Supervisor/Sub-agent 역할 메타데이터를 복원한다.
    ids.forEach((id, index) => {
      const role = COMPLAINT_ROLES[index];
      const agent = this.store.get(id);
      const session = this.sessions.get(id);
      if (agent) {
        agent.teamName = COMPLAINT_DEMO_TEAM;
        agent.agentName = role.name;
        agent.isTeamLead = role.key === 'supervisor' || undefined;
        // Complaint demo change: clear any old persisted leadAgentId so the five
        // demo characters are never treated as disposable sub-agents.
        agent.leadAgentId = undefined;
        this.store.broadcast({
          type: 'agentTeamInfo',
          id,
          teamName: COMPLAINT_DEMO_TEAM,
          agentName: role.name,
          isTeamLead: agent.isTeamLead,
          leadAgentId: undefined,
        });
      }
      if (session) {
        session.roleKey = role.key;
        if (session.messages.length === 0 || session.messages[0].role !== 'system') {
          session.messages = [];
        }
        session.messages[0] = {
          role: 'system',
          content: `${SYSTEM_PROMPT}\nYou are ${role.name}. ${role.description}.`,
        };
      }
    });
  }

  private async runDemoStep(
    client: OpenRouterClient,
    supervisorId: number,
    agentId: number,
    label: string,
    promptLines: string[],
    visibleAction: string,
    exposeOutput = false,
  ): Promise<void> {
    const session = this.sessions.get(agentId);
    const agent = this.store.get(agentId);
    if (!session || !agent) return;
    const toolId = `complaint-demo-${agentId}-${Date.now()}`;
    const prompt = promptLines.join('\n');
    this.store.broadcast({
      type: 'agentMessage',
      id: supervisorId,
      role: 'system',
      content: `${label}: ${agent.agentName ?? `Agent #${agentId}`} running...`,
    });
    session.running = true;
    agent.isWaiting = false;
    agent.lastDataAt = Date.now();
    this.store.broadcast({ type: 'agentStatus', id: agentId, status: 'active' });
    this.store.broadcast({
      type: 'agentToolStart',
      id: agentId,
      toolId,
      status: label,
      toolName: 'OpenRouter',
    });
    try {
      // Complaint demo change: 업무는 반드시 컴퓨터 앞 좌석에 앉은 뒤 수행한다는
      // 시각 규칙을 보장하기 위해 active 상태를 먼저 보내고 잠시 기다린다.
      await sleep(WORK_SETTLE_MS);
      const response = await client.chat([...session.messages, { role: 'user', content: prompt }]);
      session.messages.push({ role: 'user', content: prompt });
      session.messages.push({ role: 'assistant', content: response.content });
      agent.inputTokens += response.inputTokens;
      agent.outputTokens += response.outputTokens;
      this.store.broadcast({
        type: 'agentMessage',
        id: supervisorId,
        role: 'assistant',
        // Complaint demo change: 하위 에이전트는 산출물 전문이 아니라
        // "어떤 행위를 했는지"만 메시지 창에 표시한다. 최종 답변만 Supervisor가 공개한다.
        senderId: agentId,
        content: exposeOutput
          ? `${agent.agentName ?? `Agent #${agentId}`}\n${response.content}`
          : visibleAction,
        // Detail popover change: each complaint demo action carries the
        // actual input passed to the sub-agent and the output it produced.
        detail: {
          input: prompt,
          output: response.content,
        },
      });
      this.store.broadcast({
        type: 'agentTokenUsage',
        id: agentId,
        inputTokens: agent.inputTokens,
        outputTokens: agent.outputTokens,
      });
    } catch (err) {
      this.store.broadcast({
        type: 'agentMessage',
        id: supervisorId,
        role: 'system',
        content: `${agent.agentName ?? `Agent #${agentId}`}: ${
          err instanceof Error ? err.message : String(err)
        }`,
      });
    } finally {
      session.running = false;
      agent.isWaiting = true;
      this.store.broadcast({ type: 'agentToolDone', id: agentId, toolId });
      this.store.broadcast({ type: 'agentToolsClear', id: agentId });
      this.store.broadcast({ type: 'agentStatus', id: agentId, status: 'waiting' });
    }
  }

  private async performHandoff(fromId: number, toId: number, action: string): Promise<void> {
    // Complaint demo change: A → B 데이터 이관은 반드시 캐릭터가 만나서 전달하도록
    // 서버가 handoff 이벤트를 보내고, 다음 단계 실행 전 고정 대기 시간을 둔다.
    this.store.broadcast({ type: 'agentHandoff', fromId, toId, action });
    this.store.broadcast({ type: 'agentMessage', id: fromId, role: 'system', content: action });
    await sleep(HANDOFF_WAIT_MS);
  }

  private lastAgentMessage(agentId: number): string {
    const messages = this.sessions.get(agentId)?.messages ?? [];
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'assistant') return messages[i].content;
    }
    return '';
  }

  restoreExistingSessions(): void {
    for (const agent of this.store.values()) {
      if (agent.providerId === 'openrouter' && !this.sessions.has(agent.id)) {
        this.sessions.set(agent.id, {
          messages: [{ role: 'system', content: SYSTEM_PROMPT }],
          running: false,
        });
      }
    }
  }
}

export function getEnvOpenRouterConfig(): OpenRouterConfig {
  const persistedConfig = readConfig();
  return {
    apiKey: process.env.OPENROUTER_API_KEY ?? persistedConfig.openRouterApiKey,
    model: process.env.PIXEL_AGENTS_OPENROUTER_MODEL ?? DEFAULT_OPENROUTER_MODEL,
    baseUrl: process.env.PIXEL_AGENTS_OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1',
  };
}

export function getHomeCwd(): string {
  return os.homedir();
}

function traceMessage(message: string): string {
  return message.trim() || '(no output)';
}

function getComplaintByNo(no: number): { no: number; title: string; body: string } {
  const normalized = Math.min(40, Math.max(1, Math.floor(no)));
  return DEMO_COMPLAINTS[normalized - 1];
}

function normalizeTone(tone: string): string {
  const value = tone.trim();
  if (!value) return '중립';
  if (value.includes('친절')) return '친절';
  if (value.includes('간결')) return '간결';
  if (value.includes('단호')) return '단호';
  return '중립';
}

function pickOpenRouterAgentName(id: number): string {
  const base = OPENROUTER_AGENT_NAMES[(id - 1) % OPENROUTER_AGENT_NAMES.length];
  return `${base}-${String(id).padStart(2, '0')}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
