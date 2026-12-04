import { expect, type APIRequestContext } from '@playwright/test';

/** An open socket precedes the authoritative runtime/model offer. */
export async function expectThreadOffer(api: APIRequestContext, workerId: string, agentId: string, model: string) {
  await expect.poll(async () => {
    const response = await api.get('/api/workers');
    expect(response.status()).toBe(200);
    const workers = await response.json() as {workerId:string;agentModels?:{agentId:string;models:string[];readiness?:{state:string}}[]}[];
    return workers.find(w=>w.workerId===workerId)?.agentModels?.some(a=>a.agentId===agentId && a.readiness?.state==='ready' && a.models.includes(model)) ?? false;
  }, {timeout:30_000}).toBe(true);
}
