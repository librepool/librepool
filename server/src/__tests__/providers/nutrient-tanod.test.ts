import { afterEach, describe, expect, it, vi } from 'vitest';
import { NutrientProvider } from '../../providers/nutrient.js';
import { tanodEmbed, tanodLabels, tanodTranslate } from '../../providers/tanod.js';
import { keylessPlatformsInCatalog } from '../../services/keyless-defaults.js';

describe('Nutrient and Tanod catalog support', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('rejects paid and non-chat Nutrient aliases before sending a request', async () => {
    const fetch=vi.fn(); vi.stubGlobal('fetch',fetch);
    const provider=new NutrientProvider();
    for(const id of ['nutrient-l','nutrient-embedding','nutrient-systemone']){
      await expect(provider.chatCompletion('dummy',[],id)).rejects.toMatchObject({status:400});
      await expect(provider.streamChatCompletion('dummy',[],id).next()).rejects.toMatchObject({status:400});
    }
    expect(fetch).not.toHaveBeenCalled();
  });
  it('pins the Nutrient endpoint and rejects substituted chat completions', async () => {
    const fetch=vi.fn(async()=>Response.json({model:'nutrient-m',choices:[{index:0,finish_reason:'stop',message:{role:'assistant',content:'wrong route'}}]}));
    vi.stubGlobal('fetch',fetch);
    await expect(new NutrientProvider().chatCompletion('dummy',[],'nutrient-s',{max_tokens:16})).rejects.toThrow(/unexpected model/);
    expect(fetch).toHaveBeenCalledWith('https://api.nutrient.io/ai/v1/chat/completions',expect.objectContaining({redirect:'error',body:expect.stringContaining('"max_completion_tokens":16')}));
  });
  it('treats a payment challenge as exhausted quota; sends no key, signature or second request', async () => {
    const fetch=vi.fn(async()=>new Response('Payment required',{status:402}));vi.stubGlobal('fetch',fetch);
    await expect(tanodEmbed('small-en',['hello'],384)).rejects.toMatchObject({status:429});
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('https://tanod.dev/v1/embed',expect.objectContaining({redirect:'error',headers:{'Content-Type':'application/json','X-Tanod-Free':'1'}}));
  });
  it('accepts Tanod’s canonical source without its optional alias, but rejects a conflicting alias',async()=>{
    const source='intfloat/multilingual-e5-small', embedding=Array.from({length:384},(_,i)=>Number(i===0));
    const ok={model:{source},dimensions:384,data:[{index:0,embedding}],usage:{tokens:1}};
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json(ok)));
    await expect(tanodEmbed('multilingual',['hello'],384)).resolves.toEqual({vectors:[embedding],inputTokens:1});
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json({...ok,model:{source,alias:'small-en'}})));
    await expect(tanodEmbed('multilingual',['hello'],384)).rejects.toThrow(/Unexpected Tanod embedding model/);
  });
  it('rejects incompatible vectors, translations and duplicate labels',async()=>{
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json({model:{source:'wrong'},data:[],engine:'other',text:'hello'})));
    await expect(tanodEmbed('multilingual',['a'],384)).rejects.toThrow(/Unexpected/);
    await expect(tanodTranslate('chat','fr','en')).rejects.toThrow(/Invalid/);
    vi.stubGlobal('fetch',vi.fn(async()=>Response.json({model:{source:'cross-encoder/nli-deberta-v3-xsmall'},labels:[{label:'red',score:1},{label:'red',score:0}]})));
    await expect(tanodLabels('flag',['red','blue'],'')).rejects.toThrow(/Malformed/);
  });
  it.each([
    ['HTML', '<html>gateway error page</html>'],
    ['truncated JSON', '{"model":{"source":"intfloat/multilingual-e5-small"'],
  ])('classifies a 200 non-JSON body from Tanod as a 502 (%s)', async (_label, body) => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response(body, { status: 200 })));
    const runs: Array<() => Promise<unknown>> = [
      () => tanodEmbed('multilingual', ['hello'], 384),
      () => tanodLabels('flag', ['red', 'blue'], ''),
      () => tanodTranslate('chat', 'fr', 'en'),
    ];
    for (const run of runs) {
      const err = await run().catch(e => e);
      expect(err).not.toBeInstanceOf(SyntaxError);
      expect(err).toMatchObject({ status: 502 });
      expect((err as Error).message).toBe('Tanod returned a non-JSON response');
    }
  });

  it('leaves abort errors from the Tanod request classified as aborts', async () => {
    const controller = new AbortController();
    const abortError = new DOMException('The operation was aborted.', 'AbortError');
    vi.stubGlobal('fetch', vi.fn(async () => {
      controller.abort(abortError);
      throw abortError;
    }));
    const err = await tanodEmbed('multilingual', ['hello'], 384, controller.signal).catch(e => e);
    expect(err).toMatchObject({ name: 'AbortError' });
    expect(err.message).toMatch(/aborted/);
    expect(err.message).not.toMatch(/Tanod returned a non-JSON response/);
  });

  it('only suggests keyless setup when the applied feed exposes Tanod',()=>{
    expect(keylessPlatformsInCatalog({})).not.toContain('tanod');
    expect(keylessPlatformsInCatalog({specialistTextModels:[{platform:'tanod',enabled:false}]})).not.toContain('tanod');
    expect(keylessPlatformsInCatalog({specialistTextModels:[{platform:'tanod',enabled:true}]})).toContain('tanod');
  });
});
