import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  formatCustomHeadersText,
  isConnectionProfileAssignment,
  makeConnectionProfileAssignment,
  parseConnectionProfileId,
  parseCustomHeadersText,
  type ApiChannel,
} from '@/api/settings';
import * as context from '@/st/context';
import type { STContext } from '@/st/context';
import { RESUMMARY_THINKING_CHECKLIST } from '@/memory/prompts';
import {
  buildRequestBody,
  connectionProfileAvailable,
  fetchModels,
  requestCompletion,
  requestViaConnectionProfile,
} from './client';

const channel: ApiChannel = {
  id: 'ch1',
  name: '测试渠道',
  url: 'https://api.example.com',
  key: 'k',
  model: 'm',
  temperature: 1,
  maxTokens: 1024,
  timeoutSec: 60,
  stream: false,
  excludeParams: [],
  reasoningEffort: '',
};

describe('buildRequestBody:思考强度与两条源分支', () => {
  const msgs = [{ role: 'user' as const, content: 'hi' }];
  const build = (over: Partial<ApiChannel> = {}) =>
    buildRequestBody({ ...channel, ...over }, msgs, 'https://api.example.com/v1', false);

  it('未设思考强度 → 走 openai 源(除新增的 tool_choice 外,请求体与加功能前一致)', () => {
    expect(build()).toEqual({
      chat_completion_source: 'openai',
      reverse_proxy: 'https://api.example.com/v1',
      proxy_password: 'k',
      model: 'm',
      messages: msgs,
      temperature: 1,
      max_tokens: 1024,
      stream: false,
      tool_choice: 'none',
      presence_penalty: 0,
      frequency_penalty: 0,
    });
  });

  it('两条源分支都带 tool_choice:none(给防截断类 fetch 拦截器的放行握手)', () => {
    // Dramatron 等拦截器看到调用方自带 tool_choice 就不注入合成工具;
    // 若用户真想让第三方改写,可用 excludeParams 删掉它。
    expect(build().tool_choice).toBe('none');
    expect(build({ reasoningEffort: 'high' }).tool_choice).toBe('none');
    expect(build({ excludeParams: ['tool_choice'] }).tool_choice).toBeUndefined();
  });

  it('设了思考强度 → 切 custom 源,并经 custom_include_body 透传', () => {
    const body = build({ reasoningEffort: 'high' });
    expect(body.chat_completion_source).toBe('custom');
    expect(body.custom_url).toBe('https://api.example.com/v1');
    // 顶层不发 reasoning_effort:openai/custom 源都卡模型名白名单,
    // 模型名恰好命中时会覆盖掉我们真正想发的值
    expect(body.reasoning_effort).toBeUndefined();
    expect(JSON.parse(body.custom_include_body as string)).toEqual({ reasoning_effort: 'high' });
  });

  it('custom 源必须靠 header 带 key:proxy_password 在该源下不被读取', () => {
    const body = build({ reasoningEffort: 'high' });
    expect(body.proxy_password).toBeUndefined();
    expect(JSON.parse(body.custom_include_headers as string)).toEqual({
      Authorization: 'Bearer k',
    });
  });

  it('key 含 YAML 元字符时仍能安全注入(靠 JSON.stringify 转义)', () => {
    // 手拼 YAML 会在这类 key 上解析失败;而 ST 的 mergeObjectWithYaml 是静默忽略,
    // header 注入失败 → 退回读 ST 自己的 Custom 密钥 → 可能把别家的 key 发到本端点。
    const nasty = 'sk-a:b#c{d}e*f "g"';
    const body = build({ reasoningEffort: 'high', key: nasty });
    expect(JSON.parse(body.custom_include_headers as string).Authorization).toBe(`Bearer ${nasty}`);
  });

  it('空白字符串视同未设(不误切 custom 源)', () => {
    expect(build({ reasoningEffort: '   ' }).chat_completion_source).toBe('openai');
  });

  it('取值不做白名单:非常规值原样透传', () => {
    const body = build({ reasoningEffort: '我自己的档位' });
    expect(JSON.parse(body.custom_include_body as string).reasoning_effort).toBe('我自己的档位');
  });

  it('excludeParams 在两条分支下都照常生效', () => {
    expect(build({ excludeParams: ['temperature'] }).temperature).toBeUndefined();
    expect(
      build({ excludeParams: ['temperature'], reasoningEffort: 'high' }).temperature,
    ).toBeUndefined();
  });
});

describe('visible compression audit transport', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([false, true] as const)('keeps the checklist and raw audit (stream=%s)', async stream => {
    vi.spyOn(context, 'getContext').mockReturnValue({
      getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    } as unknown as STContext);
    const raw = '<thinking>F1 | verified</thinking>{"summary":"Verified facts."}';
    const response = stream
      ? new Response(`data: ${JSON.stringify({ choices: [{ delta: { content: raw } }] })}\n\ndata: [DONE]\n\n`)
      : Response.json({ choices: [{ message: { content: raw } }] });
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(response);
    vi.stubGlobal('fetch', fetchMock);
    const messages = [
      { role: 'system' as const, content: 'Task schema and compression rules.' },
      { role: 'user' as const, content: 'Compress the supplied summaries.' },
      { role: 'system' as const, content: RESUMMARY_THINKING_CHECKLIST },
    ];

    expect(await requestCompletion({ ...channel, stream }, messages)).toBe(raw);
    const body = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    // 已取消预填充:请求体逐字保留传入消息,不再裁掉尾 assistant
    expect(body.messages).toEqual(messages);
    expect(body.messages[0]).toEqual(messages[0]);
    expect(body.messages).toContainEqual({ role: 'system', content: RESUMMARY_THINKING_CHECKLIST });
    expect(messages).toHaveLength(3);
  });
});

describe('自定义请求头(customHeaders)与代理透传', () => {
  const msgs = [{ role: 'user' as const, content: 'hi' }];
  const build = (over: Partial<ApiChannel> = {}) =>
    buildRequestBody({ ...channel, ...over }, msgs, 'https://opencode.ai/zen/go/v1', false);

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('仅配置 customHeaders(未设思考强度) → 走 custom 源并透传 header，不额外发 custom_include_body', () => {
    const body = build({
      customHeaders: {
        'User-Agent': 'opencode/1.0',
        'X-Custom-Trace': 'abc:123',
      },
    });
    expect(body.chat_completion_source).toBe('custom');
    expect(body.custom_url).toBe('https://opencode.ai/zen/go/v1');
    expect(body.custom_include_body).toBeUndefined();
    expect(JSON.parse(body.custom_include_headers as string)).toEqual({
      Authorization: 'Bearer k',
      'User-Agent': 'opencode/1.0',
      'X-Custom-Trace': 'abc:123',
    });
  });

  it('同时配置 customHeaders 与 reasoningEffort → 两者一并透传', () => {
    const body = build({
      reasoningEffort: 'medium',
      customHeaders: { 'HTTP-Referer': 'https://example.com' },
    });
    expect(body.chat_completion_source).toBe('custom');
    expect(JSON.parse(body.custom_include_headers as string)).toEqual({
      Authorization: 'Bearer k',
      'HTTP-Referer': 'https://example.com',
    });
    expect(JSON.parse(body.custom_include_body as string)).toEqual({
      reasoning_effort: 'medium',
    });
  });

  it('用户显式写了 authorization(不区分大小写) → 覆盖默认 Authorization，不出现大小写重复键', () => {
    const body = build({
      customHeaders: {
        authorization: 'CustomToken xyz',
        'X-Client': 'bbs',
      },
    });
    const parsed = JSON.parse(body.custom_include_headers as string);
    expect(parsed).toEqual({
      authorization: 'CustomToken xyz',
      'X-Client': 'bbs',
    });
    expect(parsed.Authorization).toBeUndefined();
  });

  it('空对象 customHeaders 不误切 custom 源', () => {
    expect(build({ customHeaders: {} }).chat_completion_source).toBe('openai');
  });

  it('fetchModels 在配置 customHeaders 时也走 custom 源并带 custom_include_headers', async () => {
    vi.spyOn(context, 'getContext').mockReturnValue({
      getRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
    } as unknown as STContext);
    const fetchMock = vi.fn<typeof fetch>().mockResolvedValue(
      Response.json({ data: [{ id: 'deepseek-v4.1-flash' }] }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const list = await fetchModels({
      url: 'https://opencode.ai/zen/go/v1',
      key: 'sk-test',
      customHeaders: { 'User-Agent': 'opencode/1.0' },
    });
    expect(list).toEqual(['deepseek-v4.1-flash']);
    const reqBody = JSON.parse(fetchMock.mock.calls[0][1]?.body as string);
    expect(reqBody.chat_completion_source).toBe('custom');
    expect(reqBody.custom_url).toBe('https://opencode.ai/zen/go/v1');
    expect(JSON.parse(reqBody.custom_include_headers)).toEqual({
      Authorization: 'Bearer sk-test',
      'User-Agent': 'opencode/1.0',
    });
  });

  it('parseCustomHeadersText 支持逐行 Key: Value(含 URL 冒号与注释)以及 JSON 对象', () => {
    const lineRes = parseCustomHeadersText('# 注释\nUser-Agent: opencode/1.0\nHTTP-Referer: https://example.com:8443/path\n');
    expect(lineRes.error).toBe('');
    expect(lineRes.headers).toEqual({
      'User-Agent': 'opencode/1.0',
      'HTTP-Referer': 'https://example.com:8443/path',
    });
    expect(formatCustomHeadersText(lineRes.headers)).toBe(
      'User-Agent: opencode/1.0\nHTTP-Referer: https://example.com:8443/path',
    );

    const jsonRes = parseCustomHeadersText('{"User-Agent":"opencode/1.0","X-Flag":1}');
    expect(jsonRes.error).toBe('');
    expect(jsonRes.headers).toEqual({ 'User-Agent': 'opencode/1.0', 'X-Flag': '1' });

    expect(parseCustomHeadersText('invalid-line-without-colon').error).not.toBe('');
    expect(parseCustomHeadersText('{bad json').error).not.toBe('');
  });
});

describe('酒馆连接管理(Connection Manager)API 预设调用', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('任务指派前缀编码与解析', () => {
    const encoded = makeConnectionProfileAssignment('prof-123');
    expect(encoded).toBe('st_profile:prof-123');
    expect(isConnectionProfileAssignment(encoded)).toBe(true);
    expect(parseConnectionProfileId(encoded)).toBe('prof-123');
    expect(isConnectionProfileAssignment('ch_1')).toBe(false);
    expect(parseConnectionProfileId('')).toBeNull();
  });

  it('调用 ConnectionManagerRequestService.sendRequest 时启用 includePreset 以保留自定义请求头并关闭 instruct', async () => {
    const sendRequest = vi.fn().mockResolvedValue({ content: '  ok  ' });
    vi.spyOn(context, 'getContext').mockReturnValue({
      ConnectionManagerRequestService: { sendRequest },
    } as unknown as STContext);

    expect(connectionProfileAvailable()).toBe(true);
    const msgs = [{ role: 'user' as const, content: 'hello' }];
    const reply = await requestViaConnectionProfile('7a223c3d-90c2-4aca-883d-7d1f94cb59f2', msgs, {
      maxTokens: 4096,
    });

    expect(reply).toBe('ok');
    expect(sendRequest).toHaveBeenCalledOnce();
    const [profileId, prompt, maxTokens, custom] = sendRequest.mock.calls[0];
    expect(profileId).toBe('7a223c3d-90c2-4aca-883d-7d1f94cb59f2');
    expect(prompt).toEqual(msgs);
    expect(maxTokens).toBe(4096);
    expect(custom).toMatchObject({
      stream: false,
      extractData: true,
      includePreset: true,
      includeInstruct: false,
    });
    expect(custom.signal).toBeInstanceOf(AbortSignal);
  });

  it('兼容 result.choices 与异步生成器返回形态', async () => {
    const sendRequest = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, result: { choices: [{ message: { content: 'from-result' } }] } })
      .mockImplementationOnce(async () => ({
        async *[Symbol.asyncIterator]() {
          yield { text: 'hel' };
          yield { text: 'hello stream' };
        },
      }));
    vi.spyOn(context, 'getContext').mockReturnValue({
      ConnectionManagerRequestService: { sendRequest },
    } as unknown as STContext);

    expect(await requestViaConnectionProfile('p1', [{ role: 'user', content: 'a' }])).toBe('from-result');
    expect(await requestViaConnectionProfile('p1', [{ role: 'user', content: 'b' }])).toBe('hello stream');
  });

  it('宿主缺少 ConnectionManagerRequestService 时明确报错', async () => {
    vi.spyOn(context, 'getContext').mockReturnValue({} as unknown as STContext);
    expect(connectionProfileAvailable()).toBe(false);
    await expect(
      requestViaConnectionProfile('p1', [{ role: 'user', content: 'a' }]),
    ).rejects.toThrow('ConnectionManagerRequestService');
  });
});
