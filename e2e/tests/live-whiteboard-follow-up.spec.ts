import type { PPTElement, PPTShapeElement } from '@openmaic/dsl';
import { expect, test } from '../fixtures/base';
import { seedDatabase } from '../fixtures/interactive-state';
import fixture from '../../eval/whiteboard-layout/scenarios/demand-shift-follow-up.json';

test('asks about the live green arrow and presents the new equilibrium with its narration', async ({page}, info) => {
  test.setTimeout(150_000);
  const stageId = await seedDatabase(page);
  const identity = await page.request.get('/api/persistence/learner-key');
  const {learnerKey} = await identity.json();
  const sessionId = `whiteboard:${encodeURIComponent(stageId)}:${encodeURIComponent(learnerKey)}`;
  const runtime = '/api/persistence/runtime/sessions';
  const now = new Date().toISOString();
  const created = await page.request.post(runtime, {data: {id: sessionId, kind:'whiteboard',stageId,learnerKey,status:'active',createdAt:now,updatedAt:now}});
  expect(created.ok()).toBe(true);
  let seq: number | null = null;
  async function add(element: PPTElement) {
    const id = `add-${element.id}`;
    const res = await page.request.post(`${runtime}/${encodeURIComponent(sessionId)}/records`, {data: {
      id, sessionId, createdAt:now, expectedLastSeq:seq, payload: {payloadVersion:1,operationId:id,operation:{kind:'element_added',element}},
    }});
    expect(res.ok(), await res.text()).toBe(true);
    seq = (await res.json()).seq;
  }
  for (const e of fixture.initialStoreState.whiteboardElements as PPTElement[]) await add(e);
  const pickedSeq = seq;
  const point: PPTShapeElement = {type:'shape',id:'new-equilibrium',left:335,top:215,width:10,height:10,viewBox:[10,10],
    path:'M5 0 A5 5 0 1 1 5 10 A5 5 0 1 1 5 0 Z',fill:'#222222',fixedRatio:true,rotate:0};
  const answer = 'At the same price, people demand a larger quantity. The demand curve shifts right.';
  await page.route('**/api/chat/pi', async route => {
    await add(point);
    const events = [
      {type:'agent_start',data:{messageId:'turn-1',agentId:'default-1',agentName:'Teacher'}},
      {type:'text_delta',data:{messageId:'turn-1',content:answer}},
      {type:'whiteboard',data:{kind:'projection',stageId,lastSeq:seq,addedElementId:point.id}},
      {type:'text_delta',data:{messageId:'turn-1',content:'At the new intersection, equilibrium price and quantity both rise.'}},
      {type:'agent_end',data:{messageId:'turn-1',agentId:'default-1'}},
      {type:'done',data:{totalActions:1,totalAgents:1,agentHadContent:true,cueUserReceived:true}},
    ];
    await route.fulfill({headers:{'Content-Type':'text/event-stream','X-OpenMAIC-Element-Reference-Accepted':'1'},
      body:events.map(e => `data: ${JSON.stringify(e)}\n\n`).join('')});
  });
  await page.goto(`/classroom/${stageId}`);
  await page.getByTitle('Open Whiteboard',{exact:true}).click();
  const arrow = page.locator('[data-maic-element-id="demand-shift"] svg > path');
  await expect(arrow).toHaveAttribute('marker-end',/url/);
  await page.getByRole('button',{name:'Reference content',exact:true}).click();
  await expect(page.getByTestId('whiteboard-element-pick-overlay')).toBeVisible();
  const center = await arrow.evaluate(path => {
    const line = path as SVGPathElement;
    const p = line.getPointAtLength(line.getTotalLength()/2).matrixTransform(line.getScreenCTM()!);
    return {x:p.x,y:p.y};
  });
  await page.mouse.click(center.x,center.y);
  const outline = page.getByTestId('whiteboard-element-reference-outline');
  await expect(outline).toHaveAttribute('data-element-id','demand-shift');
  await page.keyboard.press('T');
  const input = page.getByPlaceholder('Type your message...',{exact:true});
  await input.fill(fixture.turns[0].userMessage);
  const posted = page.waitForRequest('**/api/chat/pi');
  await input.press('Enter');
  expect((await posted).postDataJSON().elementReference).toMatchObject({
    kind:'whiteboard_element',elementId:'demand-shift',runtime:{stageId,lastSeq:pickedSeq},
  });
  const draw = 'openmaic.whiteboard.first-draw-event', visible = 'openmaic.whiteboard.first-visible-stroke';
  await expect.poll(() => page.evaluate(name => performance.getEntriesByName(name).length, draw)).toBe(1);
  await expect(outline).toBeVisible();
  const mark = page.locator('[data-maic-element-id="new-equilibrium"]');
  await expect(mark).toHaveCount(0);
  await expect(mark).toHaveCount(1, {timeout:25_000});
  await expect(arrow).toHaveCount(1);
  await expect.poll(() => page.evaluate(name => performance.getEntriesByName(name).length, visible)).toBe(1);
  const [received,painted] = await page.evaluate(names => names.map(n=>performance.getEntriesByName(n)[0].duration),[draw,visible]);
  expect(painted).toBeGreaterThan(received);
  await info.attach('first-stroke.json',{body:JSON.stringify({received,painted}),contentType:'application/json'});
});
