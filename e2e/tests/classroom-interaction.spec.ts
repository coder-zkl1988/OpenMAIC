import { test, expect } from '../fixtures/base';
import { ClassroomPage } from '../pages/classroom.page';
import { createSettingsStorage } from '../fixtures/test-data/settings';
import { defaultTheme } from '../fixtures/test-data/slide-theme';
import { seedServerDocument, uniqueStageId } from '../fixtures/server-seed';

const TEST_STAGE_PREFIX = 'e2e-test-stage';

const SETTINGS_STORAGE = createSettingsStorage({ sidebarCollapsed: false });

/** Seed a course with 3 slide scenes through the server, as this page's owner. */
async function seedDatabase(page: import('@playwright/test').Page): Promise<string> {
  // Inject settings before navigating so it's available immediately on load
  await page.addInitScript((settings) => {
    localStorage.setItem('maic:account:settings-storage', settings);
    localStorage.setItem('locale', 'en-US');
  }, SETTINGS_STORAGE);

  await page.goto('/', { waitUntil: 'networkidle' });

  const stageId = uniqueStageId(TEST_STAGE_PREFIX);
  const now = Date.now();
  // Scene content uses SlideContent shape: { type: 'slide', canvas: Slide }
  const makeSlideContent = (title: string, elId: string) => ({
    type: 'slide',
    canvas: {
      id: `slide-${elId}`,
      viewportSize: 1000,
      viewportRatio: 0.5625,
      theme: defaultTheme,
      elements: [
        {
          type: 'text',
          id: `el-${elId}`,
          content: title,
          left: 50,
          top: 50,
          width: 900,
          height: 100,
        },
      ],
    },
  });
  const titles = ['基本概念', '光反应', '暗反应'];
  const scripts = [
    [
      {
        id: 'teacher-narration',
        type: 'speech',
        text: 'What happens to the energy absorbed by each leaf? '.repeat(18),
      },
    ],
    [
      { id: 'open-board', type: 'wb_open' },
      {
        id: 'draw-board',
        type: 'wb_draw_text',
        x: 60,
        y: 100,
        content: 'Light energy becomes chemical energy',
      },
      { id: 'narrate-board', type: 'speech', text: 'Follow the energy on the board. '.repeat(6) },
      { id: 'close-board', type: 'wb_close' },
    ],
    [
      {
        id: 'whole-class-question',
        type: 'discussion',
        topic: 'How would you explain the role of light?',
      },
    ],
  ];
  await seedServerDocument(page, {
    stage: {
      id: stageId,
      name: '光合作用',
      agentIds: ['default-1', 'default-2', 'default-3'],
      description: '',
      style: 'professional',
      createdAt: now,
      updatedAt: now,
    },
    scenes: titles.map((title, order) => ({
      id: `scene-${order}`,
      stageId,
      type: 'slide',
      title,
      order,
      content: makeSlideContent(title, String(order)),
      actions: scripts[order],
      createdAt: now,
      updatedAt: now,
    })),
    // Empty outlines = all scenes generated, no pending work
    outline: { outlines: [], createdAt: now, updatedAt: now },
  });
  return stageId;
}

test.describe('Classroom Interaction', () => {
  let stageId: string;

  test.beforeEach(async ({ page }) => {
    stageId = await seedDatabase(page);
  });

  test('loads classroom and switches scenes', async ({ page }) => {
    const classroom = new ClassroomPage(page);
    await classroom.goto(stageId);
    await classroom.waitForLoaded();

    // Sidebar shows 3 scenes
    await expect(classroom.sidebarScenes).toHaveCount(3, { timeout: 10_000 });

    // First scene title visible
    await expect(classroom.getSceneTitle(0)).toContainText('基本概念');

    // Click second scene
    await classroom.clickScene(1);

    // Verify second scene is now active — heading in the top bar shows the current scene name
    await expect(page.getByRole('heading', { name: '光反应' })).toBeVisible();
  });

  test('opens the interaction panel with the classroom and preserves the addressed draft', async ({
    page,
  }) => {
    await new ClassroomPage(page).goto(stageId);
    const roster = page.getByTestId('participants');
    const composer = page.getByTestId('classroom-composer');
    const question = composer.getByRole('textbox');
    await expect(roster).toBeVisible();
    await expect(question).toBeVisible();
    await expect(page.getByTestId('caption-strip')).toBeVisible();
    await roster
      .locator('[data-agent-id="default-3"][data-testid="classmate-card-trigger"]')
      .click();
    await expect(page.getByTestId('classmate-card-intro')).toBeVisible();
    await page.getByTestId('classmate-card-ask').click();
    await expect(question).toHaveValue(/^@.+ /);
    await expect(question).toBeFocused();
    await question.fill('@');
    await expect(page.getByTestId('agent-mention-menu')).toBeVisible();
    await page.getByTestId('agent-mention-option').first().click();
    await expect(question).toHaveValue(/^@.+ /);
    const beforeFullscreen = await question.inputValue();
    await page
      .getByTestId('control-bar')
      .getByRole('button', { name: 'Fullscreen', exact: true })
      .click();
    const dock = page.getByTestId('presentation-dock');
    await expect(dock).toBeVisible();
    await page.keyboard.press('t');
    await expect(dock.getByRole('textbox')).toHaveValue(beforeFullscreen);
    await dock.getByRole('textbox').fill(beforeFullscreen + 'Observation');
    await dock.getByRole('button', { name: 'Exit Fullscreen', exact: true }).click();
    await expect(dock).toHaveCount(0);
    await expect(question).toBeVisible();
    await expect(question).toHaveValue(beforeFullscreen + 'Observation');
    const draft = (await question.inputValue()) + Array(24).fill('A longer question').join('\n');
    await question.fill(draft);
    await expect
      .poll(() => question.evaluate((el) => el.scrollHeight > el.clientHeight))
      .toBe(true);
    await page.getByRole('button', { name: 'Collapse interaction panel' }).click();
    await expect(question).toBeHidden();
    await page.getByTestId('open-classroom-interaction').click();
    await expect(question).toHaveValue(draft);
    await page.getByTestId('whiteboard-toggle').click();
    await expect(page.getByTestId('whiteboard-slide-pip')).toBeVisible();
    await page.getByTestId('whiteboard-slide-pip').click();
    await expect(page.getByTestId('whiteboard-slide-pip')).toBeHidden();
  });

  test('routes a side question and a named classmate while the teacher keeps lecturing', async ({
    page,
  }) => {
    const requests: {
      agentIds: string[];
      addressedAgentIds?: string[];
      asideToLecture?: boolean;
    }[] = [];
    await page.route('**/api/chat/pi', async (route) => {
      const { config } = route.request().postDataJSON();
      requests.push(config);
      const agentId = config.agentIds[0];
      const messageId = 'reply-' + requests.length;
      const events = [
        { type: 'agent_start', data: { agentId, messageId, agentName: 'Side responder' } },
        { type: 'text_delta', data: { messageId, content: 'Side answer from ' + agentId } },
        { type: 'agent_end', data: { agentId, messageId } },
        { type: 'done', data: { totalActions: 0, totalAgents: 1, agentHadContent: true } },
      ];
      await route.fulfill({
        contentType: 'text/event-stream',
        body: events.map((event) => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
      });
    });
    const classroom = new ClassroomPage(page);
    await classroom.goto(stageId);
    await classroom.waitForLoaded();
    const controls = page.getByTestId('control-bar');
    const composer = page.getByTestId('classroom-composer');
    const question = composer.getByRole('textbox');
    await controls.getByRole('button', { name: 'Play', exact: true }).click();
    const pause = controls.getByRole('button', { name: 'Pause', exact: true });
    await expect(pause).toBeVisible();
    await question.fill('How is this energy used?');
    await question.press('Enter');
    const transcript = page.getByRole('tabpanel').getByRole('log');
    await expect(transcript.locator('[data-chat-bubble="user"]')).toHaveText(
      'How is this energy used?',
    );
    await expect(transcript.locator('[data-chat-bubble="agent"]')).toHaveText(
      'Side answer from default-2',
    );
    await expect(pause).toBeVisible();
    expect(requests[0]).toMatchObject({ agentIds: ['default-2'], asideToLecture: true });
    await page
      .locator('[data-agent-id="default-3"][data-testid="classmate-card-trigger"]')
      .first()
      .click();
    await page.getByTestId('classmate-card-ask').click();
    await expect(question).toHaveValue(/^@.+ /);
    await question.fill((await question.inputValue()) + 'What did you notice?');
    await question.press('Enter');
    await expect(transcript.locator('[data-chat-bubble]')).toHaveText([
      'How is this energy used?',
      'Side answer from default-2',
      /What did you notice\?/,
      'Side answer from default-3',
    ]);
    await expect(transcript.getByText('Q&A', { exact: true })).toHaveCount(0);
    expect(requests[1]).toMatchObject({
      agentIds: ['default-3'],
      addressedAgentIds: ['default-3'],
      asideToLecture: true,
    });
    await expect(pause).toBeVisible();
    await question.fill('@');
    await page.getByTestId('agent-mention-option').first().click();
    await question.fill((await question.inputValue()) + 'Can we revisit this after the sentence?');
    await question.press('Enter');
    await expect(composer.getByText(/revisit this after the sentence/).first()).toBeVisible();
    const queued = composer.getByTestId('composer-queued-question');
    await expect(queued.getByRole('button', { name: 'Cancel' })).toBeVisible();
    await queued.getByRole('button', { name: 'Cancel' }).click();
    await expect(question).toHaveValue(/Can we revisit/);
    expect(requests).toHaveLength(2);
    await expect(pause).toBeVisible();
  });

  test('plays scripted writing on the board and records a skipped class moment in the notes', async ({
    page,
  }) => {
    const classroom = new ClassroomPage(page);
    await classroom.goto(stageId);
    await classroom.waitForLoaded();
    const controls = page.getByTestId('control-bar');
    await classroom.clickScene(1);
    await controls.getByRole('button', { name: 'Play', exact: true }).click();
    await expect(page.getByTestId('whiteboard-slide-pip')).toBeVisible();
    await expect(
      page.getByText('Light energy becomes chemical energy', { exact: true }).first(),
    ).toBeVisible();
    await classroom.clickScene(2);
    const play = controls.getByRole('button', { name: 'Play', exact: true });
    if (await play.isVisible()) await play.click();
    const card = page.getByTestId('proactive-card-inline');
    await expect(card.getByTestId('proactive-card-answer')).toBeVisible();
    await card.getByTestId('proactive-card-skip').click();
    await expect(card).toHaveCount(0);
    await page.getByRole('tab', { name: 'Notes', exact: true }).click();
    await expect(page.getByText('Skipped', { exact: true }).first()).toBeVisible();
  });

  test('keeps body spacing stable for header menus and settings modal', async ({ page }) => {
    const classroom = new ClassroomPage(page);
    await classroom.goto(stageId);
    await classroom.waitForLoaded();

    const initialBodySpacing = await page.evaluate(() => {
      const styles = getComputedStyle(document.body);
      return {
        paddingRight: styles.paddingRight,
        marginRight: styles.marginRight,
      };
    });

    const expectBodyScrollState = async (locked: boolean) => {
      await expect
        .poll(() =>
          page.evaluate(() => ({
            locked: document.body.hasAttribute('data-scroll-locked'),
            paddingRight: getComputedStyle(document.body).paddingRight,
            marginRight: getComputedStyle(document.body).marginRight,
          })),
        )
        .toEqual({
          locked,
          paddingRight: initialBodySpacing.paddingRight,
          marginRight: initialBodySpacing.marginRight,
        });
    };

    await page.getByRole('button', { name: 'EN', exact: true }).click();
    await expect(page.getByRole('menuitem', { name: 'English' })).toBeVisible();
    await expectBodyScrollState(false);

    await page.keyboard.press('Escape');
    await expect(page.getByRole('menuitem', { name: 'English' })).toBeHidden();

    await page.getByRole('button', { name: 'Theme' }).click();
    await expect(page.getByRole('menuitem', { name: 'Light' })).toBeVisible();
    await expectBodyScrollState(false);

    await page.keyboard.press('Escape');
    await expect(page.getByRole('menuitem', { name: 'Light' })).toBeHidden();

    await page.getByRole('button', { name: 'Settings', exact: true }).click();
    await expect(page.getByRole('dialog', { name: 'Settings' })).toBeVisible();
    await expectBodyScrollState(true);
  });
});
