const http = require('http');
const { execFile } = require('child_process');
const { mkdtemp, rm } = require('fs/promises');
const { tmpdir } = require('os');
const { promisify } = require('util');
const path = require('path');
const { startServer } = require('../server');

async function notificationDB(code) {
  const { stdout } = await promisify(execFile)('uv', ['run', 'python', 'src/manage.py', 'shell', '-c', `
import json
from datetime import timedelta
from django.utils import timezone
from data.models import NotificationBatch, NotificationChange, TeamsDelivery
${code}
`], { cwd: path.resolve(__dirname, '../..'), env: djangoEnv() });
  return stdout.trim().split('\n').at(-1);
}

async function ageNotificationBatches() {
  // Age only editable batches, never HTTP retry schedules. A separate process
  // also proves pending notifications survive web/worker process boundaries.
  await notificationDB("NotificationBatch.objects.filter(status='open').update(send_after=timezone.now())");
}

async function deliverTeamsNotifications({ advance = true } = {}) {
  if (advance) await ageNotificationBatches();
  await promisify(execFile)('uv', ['run', 'python', 'src/manage.py', 'deliver_teams_notifications', '--once'], {
    cwd: path.resolve(__dirname, '../..'),
    env: djangoEnv(),
  });
}

async function holdSQLiteWriteLock() {
  // Exceed Django's five-second busy timeout to exercise actual cross-process contention.
  let child;
  const done = new Promise((resolve, reject) => {
    child = execFile('uv', ['run', 'python', '-u', '-c', `
import os, sqlite3, time
with sqlite3.connect(os.environ['DJANGO_DB_PATH'], timeout=10) as connection:
    connection.execute('BEGIN IMMEDIATE')
    print('locked', flush=True)
    time.sleep(7)
    connection.rollback()
`], { cwd: path.resolve(__dirname, '../..'), env: djangoEnv(), timeout: 15000 }, (error) => error ? reject(error) : resolve());
  });
  await Promise.race([
    new Promise(resolve => child.stdout.once('data', resolve)),
    done.then(() => { throw new Error('Lock process exited before acquiring the write lock'); }),
  ]);
  return { done };
}

async function configureTeams(page, url, events = ['milestone.moved', 'milestone.updated']) {
  const response = await page.goto('/workspaces/settings/teams/');
  expect(response.status()).toBe(200);
  await page.getByRole('button', { name: 'Set up new webhook', exact: true }).click();
  await page.getByLabel('Microsoft Teams webhook URL').fill(url);
  await page.getByRole('button', { name: 'Save webhook', exact: true }).click();
  await expect(page.locator('#teams-connection-status')).toHaveText('Webhook configured');
  await expect(page.locator('#teams-webhook-dialog')).not.toBeVisible();
  for (const input of await page.locator('input[name=teams_notify_events]').all()) {
    await input.setChecked(events.includes(await input.getAttribute('value')));
  }
  await page.getByRole('button', { name: 'Save workspace notifications' }).click();
  await expect(page.getByLabel('Microsoft Teams webhook URL')).toHaveValue('');
}

async function saveTeamsIdentity(page, address) {
  await page.goto('/profile/');
  await page.getByLabel('Teams email address', { exact: true }).fill(address);
  await page.getByRole('button', { name: 'Save profile', exact: true }).click();
  await expect(page.getByLabel('Teams email address', { exact: true })).toHaveValue(address.toLowerCase());
}

async function unfollowProject(project) {
  await project.getByRole('button', { name: 'Subscribed', exact: true }).click();
  await project.getByRole('button', { name: 'Unfollow', exact: true }).click();
}

async function postForm(page, url, fields) {
  return page.evaluate(async ({ url, fields }) => {
    const csrf = document.querySelector('input[name=csrfmiddlewaretoken]')?.value || document.querySelector('meta[name="csrf-token"]').content;
    const response = await fetch(url, {
      method: 'POST', headers: { 'X-CSRFToken': csrf }, body: new URLSearchParams(fields),
    });
    await response.text();
    return response.status;
  }, { url, fields });
}

async function openJournalEdit(item, label) {
  await item.locator(':scope > .journal-entry-meta, :scope > .journal-reply-meta').hover();
  await item.getByRole('button', { name: label, exact: true }).click();
}

async function openJournalReply(entry) {
  await entry.locator('> .journal-reply-composer').hover();
  await entry.getByRole('button', { name: 'Reply', exact: true }).click();
}

async function openWorkspaceCreation(page) {
  await page.getByRole('button', { name: 'Switch workspace', exact: true }).click();
  await page.getByRole('button', { name: 'Create new workspace', exact: true }).click();
  return page.getByRole('dialog', { name: 'Create new workspace', exact: true });
}

async function createWorkspace(page, name) {
  const dialog = await openWorkspaceCreation(page);
  const nameInput = dialog.getByLabel('Workspace name', { exact: true });
  await nameInput.fill(name);
  await nameInput.press('Enter');
  await expect(page.locator('#workspace-name')).toHaveText(name);
}

async function enableRoadmap(page) {
  await page.goto('/workspaces/settings/sharing/');
  await page.getByRole('button', { name: 'Enable public roadmap' }).click();
  return page.locator('#public-roadmap-link').getAttribute('href');
}

const { test, expect, login, loginThroughUI, reset, djangoEnv } = require('./fixtures');

function germanNumericDate(iso) {
  return iso.split('-').reverse().join('.');
}

function germanDate(iso) {
  const months = [
    'Jan.', 'Feb.', 'März', 'Apr.', 'Mai', 'Juni',
    'Juli', 'Aug.', 'Sept.', 'Okt.', 'Nov.', 'Dez.',
  ];
  const [year, month, day] = iso.split('-').map(Number);
  return `${day}. ${months[month - 1]} ${year}`;
}

function expectTeamsLayout(card, project, event, milestone) {
  expect(card.body[0]).toMatchObject({
    type: 'TextBlock', text: project, weight: 'Bolder', size: 'Medium', wrap: true,
  });
  expect(card.body[0].isSubtle).not.toBe(true);
  expect(card.body[0].color).not.toBe('Accent');
  expect(card.body[1]).toMatchObject({ text: event, isSubtle: true, spacing: 'None' });
  expect(card.body[2]).toMatchObject({ text: milestone, weight: 'Bolder', spacing: 'Medium', wrap: true });
  expect(card.body.some(block => block.type === 'FactSet')).toBe(false);
}

async function placeMilestoneGhost(page, project, offset = 140) {
  const row = project.locator('.chart-row.proj');
  await expect(row.locator('.creation-milestone-preview')).toBeVisible();
  const rowBox = await row.boundingBox();
  const sidebar = await project.locator('.left-cell.proj').boundingBox();
  await page.mouse.click(sidebar.x + sidebar.width + offset, rowBox.y + rowBox.height / 2);
  await expect(page.locator('#milestone-popover')).toBeVisible();
}

async function startWebhookServer(statuses = [200], beforeRespond = async () => {}) {
  const requests = [];
  const errors = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      let json = null;
      try { json = JSON.parse(body || '{}'); } catch (_) {}
      requests.push({ method: req.method, url: req.url, headers: req.headers, body, json });
      let status = statuses[Math.min(requests.length - 1, statuses.length - 1)];
      try { await beforeRespond(); } catch (error) { errors.push(String(error)); status = 500; }
      res.writeHead(status, { 'content-type': 'application/json', 'retry-after': '1' });
      res.end('{}');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/teams-webhook`,
    requests,
    errors,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

async function enableWorkload(page) {
  expect((await page.goto('/workspaces/workload/')).status()).toBe(200);
  await page.getByLabel('Enable workload reporting', { exact: true }).check();
  await expect(page.locator('[data-workload-setting="workload_enabled"]')).toHaveAttribute('data-enabled', 'true');
}

async function signInAs(page, username, { keepCheckin = false } = {}) {
  await page.locator('.sign-out-btn').click();
  await page.fill('input[name=username]', username);
  await page.fill('input[name=password]', username);
  await page.click('button[type=submit]');
  await page.waitForURL('/');
  // Most tests exercise other features; dismiss the initial, intentionally
  // blocking check-in just as a user continuing to their work would.
  const checkin = page.locator('#workload-checkin-dialog');
  if (!keepCheckin && await checkin.count()) {
    await expect(checkin).toHaveAttribute('data-initialized', 'true');
    if (await checkin.isVisible()) await page.keyboard.press('Escape');
  }
}

async function submitWorkloadExample(page, { maintenance = 30, meetings = 10 } = {}) {
  await page.goto('/workload/');
  await page.getByLabel('Maintenance percentage', { exact: true }).fill(String(maintenance));
  await page.getByLabel('Project work percentage', { exact: true }).fill('60');
  await page.getByLabel('Meetings percentage', { exact: true }).fill(String(meetings));
  await page.getByText('Optional project breakdown', { exact: true }).click();
  await page.locator('.workload-projects').getByLabel('Show all projects', { exact: true }).check();
  await page.locator('.workload-projects').getByRole('button', { name: 'Add API Migration', exact: true }).click();
  await page.getByLabel('Project work: API Migration percentage', { exact: true }).fill('40');
  await page.getByRole('button', { name: 'Save estimate', exact: true }).click();
  await expect(page.locator('#workload-status')).toContainText('Estimate saved');
}

async function seedWorkloadDashboard() {
  const { stdout } = await promisify(execFile)('uv', ['run', 'python', 'src/manage.py', 'shell', '-c', `
import json
from datetime import datetime
from django.utils import timezone
from data.models import Membership, Person, Team, WorkloadCategory, WorkloadReport, WorkloadAllocation
workspace = Membership.objects.get(user__username='member1').workspace
categories = list(WorkloadCategory.objects.filter(workspace=workspace).order_by('order', 'id'))
now = timezone.now()
def at_month(offset):
    year, month = divmod(now.year * 12 + now.month - 1 + offset, 12)
    return datetime(year, month + 1, 1, tzinfo=now.tzinfo)
def snapshot(username, offset, values):
    user = Membership.objects.get(workspace=workspace, user__username=username).user
    report = WorkloadReport.objects.create(workspace=workspace, user=user, user_label=username)
    WorkloadReport.objects.filter(pk=report.pk).update(reviewed_at=at_month(offset))
    for category, value in zip(categories, values):
        WorkloadAllocation.objects.create(report=report, category=category, category_label=category.name, supports_projects=category.supports_projects, percentage=value)
snapshot('member1', -5, [20, 70, 10])
for _ in range(22):
    snapshot('member1', -5, [40, 50, 10])
snapshot('ideaeditor', -4, [80, 10, 10])
snapshot('member1', -2, [60, 30, 10])
snapshot('ideaeditor', 0, [20, 80, 0])
team = Team.objects.create(workspace=workspace, name='Dashboard team')
person, _ = Person.objects.get_or_create(workspace=workspace, user__username='member1', defaults={'user': Membership.objects.get(workspace=workspace, user__username='member1').user, 'name': 'Dashboard member'})
person.teams.add(team)
print(json.dumps({'team': str(team.pk), 'ideaeditor': str(Membership.objects.get(workspace=workspace, user__username='ideaeditor').user_id)}))
`], { cwd: path.resolve(__dirname, '../..'), env: djangoEnv() });
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

async function ageWorkloadCheckin(days = 31, snoozeDays = 0) {
  await promisify(execFile)('uv', ['run', 'python', 'src/manage.py', 'shell', '-c', `
from datetime import timedelta
from django.utils import timezone
from data.models import WorkloadReport, Membership
WorkloadReport.objects.filter(user__username='member1').update(reviewed_at=timezone.now()-timedelta(days=${days}))
${snoozeDays ? `Membership.objects.filter(user__username='member1').update(workload_snoozed_until=timezone.now()-timedelta(days=${snoozeDays}))` : ''}
`], {
    cwd: path.resolve(__dirname, '../..'),
    env: djangoEnv(),
  });
}

// GitLab uses a real local API receiver, never a live GitLab account.
async function fakeGitLab() {
  const api = { issues: [], events: {}, status: 200, requests: [], groups: {}, failures: {}, omitFromList: false, retryAfter: '', redirectTo: '', beforeRequest: async () => {} };
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://localhost');
    api.requests.push({ path: url.pathname, query: url.search, token: req.headers['private-token'] });
    await api.beforeRequest(url);
    res.setHeader('Content-Type', 'application/json');
    if (api.retryAfter) res.setHeader('Retry-After', api.retryAfter);
    if (api.redirectTo) res.setHeader('Location', api.redirectTo);
    const status = api.failures[url.pathname] || api.status;
    if (status !== 200) { res.writeHead(status); res.end('{}'); return; }
    const group = url.pathname.match(/\/groups\/(\d+)\/projects$/);
    if (group) { res.end(JSON.stringify((api.groups[group[1]] || []).map(id => ({ id })))); return; }
    const match = url.pathname.match(/\/projects\/(\d+)\/issues(?:\/(\d+)(?:\/(resource_label_events|resource_state_events))?)?$/);
    if (!match) { res.writeHead(404); res.end('{}'); return; }
    const [, project, iid, kind] = match;
    if (kind) {
      res.end(JSON.stringify(api.events[`${project}:${iid}:${kind}`] || []));
    } else if (iid) {
      const issue = api.issues.find(i => i.project_id === Number(project) && i.iid === Number(iid));
      res.writeHead(issue ? 200 : 404); res.end(JSON.stringify(issue || {}));
    } else {
      // Force pagination even for small fixtures.
      const items = api.omitFromList ? [] : api.issues.filter(i => i.project_id === Number(project));
      const page = Number(url.searchParams.get('page') || 1);
      res.setHeader('X-Next-Page', page < items.length ? String(page + 1) : '');
      res.end(JSON.stringify(items.slice(page - 1, page)));
    }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  api.url = `http://127.0.0.1:${server.address().port}`;
  api.issue = (iid, title, extra = {}) => ({
    id: iid, iid, project_id: 101, title, labels: [], state: 'opened',
    created_at: '2025-01-01T10:00:00Z', updated_at: new Date().toISOString(),
    ...extra,
  });
  api.close = () => new Promise(resolve => server.close(resolve));
  return api;
}

async function gitlabDB(code) {
  const { stdout } = await promisify(execFile)('uv', ['run', 'python', 'src/manage.py', 'shell', '-c', `
import json
from data.models import GitLabConnection, GitLabIssue, GitLabIssueEvent, Membership, Workspace, Project
${code}
`], { cwd: path.resolve(__dirname, '../..'), env: djangoEnv() });
  return JSON.parse(stdout.trim().split('\n').at(-1));
}

async function syncGitLab() {
  await promisify(execFile)('uv', ['run', 'python', 'src/manage.py', 'sync_gitlab', '--once'], {
    cwd: path.resolve(__dirname, '../..'), env: djangoEnv(),
  });
}

async function connectGitLab(page, api) {
  const response = await page.goto('/workspaces/settings/integrations/');
  expect(response.status()).toBe(200);
  await page.getByLabel('GitLab instance URL').fill(api.url);
  await page.getByLabel('GitLab API token').fill('test-private-token');
  await page.getByLabel('GitLab project IDs').fill('101, 102');
  await page.getByRole('button', { name: 'Save GitLab connection', exact: true }).click();
  await expect(page.locator('#gitlab-connection-status')).toContainText('Connected');
}

async function bindGitLab(page, projectId, prefix) {
  await page.goto(`/projects/${projectId}/?tab=gitlab`);
  await page.getByText('GitLab project settings', { exact: true }).click();
  await page.getByLabel('GitLab title prefix').fill(prefix);
  await expect(page.locator('[data-prefix-preview]')).toHaveText(`${prefix}: …`);
  await page.getByLabel('Collect matching GitLab issues').check();
  await page.getByRole('button', { name: 'Save GitLab project settings', exact: true }).click();
  await expect(page.getByLabel('GitLab title prefix')).toHaveValue(prefix);
}

function gitlabRows(page) { return page.locator('#gitlab-issues tbody tr'); }

const mcp = require('./mcp-helpers');
const oauth = require('./oauth-helpers');

test.describe('MCP endpoint', () => {
  test('MCP OAuth discovery advertises authorization code PKCE and refresh endpoints', async ({ appPage: page, baseURL }) => {
    const unauthorized = await page.request.post('/mcp', { data: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    expect(unauthorized.status()).toBe(401);
    expect(unauthorized.headers()['www-authenticate']).toContain(`resource_metadata="${baseURL}/.well-known/oauth-protected-resource/mcp"`);
    const resource = await page.request.get('/.well-known/oauth-protected-resource/mcp');
    expect(resource.status()).toBe(200);
    expect((await resource.json()).authorization_servers).toEqual([`${baseURL}/oauth`]);
    const metadata = await page.request.get('/.well-known/oauth-authorization-server/oauth');
    expect(metadata.status()).toBe(200);
    expect(await metadata.json()).toMatchObject({ authorization_endpoint: `${baseURL}/oauth/authorize`, token_endpoint: `${baseURL}/oauth/token`, registration_endpoint: `${baseURL}/oauth/register`, revocation_endpoint: `${baseURL}/oauth/revoke`, code_challenge_methods_supported: ['S256'], grant_types_supported: ['authorization_code', 'refresh_token'] });
  });

  test('MCP OAuth login and consent bind selected workspaces and scopes', async ({ appPage: page, baseURL }) => {
    const bearer = await mcp.setup(page);
    const flow = await oauth.start(page, baseURL, { scope: 'core.read core.write workspace.admin sharing.links' });
    await page.context().clearCookies();
    await page.goto(flow.url);
    await expect(page).toHaveURL(/\/accounts\/login\//);
    await page.getByLabel('Username').fill('demo');
    await page.getByLabel('Password').fill('demo');
    await page.getByRole('button', { name: 'Sign in', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Connect an assistant' })).toBeVisible();
    expect(await page.locator('input[name="workspace"]:checked').count()).toBe(0);
    await expect(page.locator('input[value="workspace.admin"]')).not.toBeChecked();
    await expect(page.locator('input[value="sharing.links"]')).not.toBeChecked();
    const callback = await oauth.decide(page, flow, { workspaces: [bearer.workspace_id], caps: ['core.read'] });
    const response = await flow.exchange(callback.get('code'));
    expect(response.status(), await response.text()).toBe(200);
    const tokens = await response.json();
    expect(tokens.scope).toBe('core.read');
    expect(response.headers()['cache-control']).toBe('no-store');
    const workspaces = await flow.call(tokens.access_token, 'list_workspaces');
    expect(workspaces.items.map(w => w.id)).toEqual([bearer.workspace_id]);
    expect((await flow.call(tokens.access_token, 'get_me')).capabilities).toEqual(['core.read']);
    const write = await flow.rpc(tokens.access_token, 'create_project', { workspace_id: bearer.workspace_id, operation_id: mcp.randomUUID(), name: 'Denied' });
    expect((await write.json()).error.message).toContain('Unknown tool');
    const foreign = await flow.rpc(tokens.access_token, 'list_projects', { workspace_id: bearer.foreign_workspace_id });
    expect(JSON.stringify(await foreign.json())).toContain('not_found');
    await mcp.db(`Membership.objects.create(user=get_user_model().objects.get(username='demo'), workspace_id=${bearer.foreign_workspace_id}, role='pm')\nprint('null')`);
    expect((await flow.call(tokens.access_token, 'list_workspaces')).items.map(w => w.id)).toEqual([bearer.workspace_id]);
    const privateData = await mcp.db("from django_mcpz.oauth.models import AccessToken, RefreshToken, AuthorizationCode\nprint(json.dumps({'access':list(AccessToken.objects.values()),'refresh':list(RefreshToken.objects.values()),'codes':list(AuthorizationCode.objects.values())},default=str))");
    expect(JSON.stringify(privateData)).not.toContain(tokens.access_token);
    expect(JSON.stringify(privateData)).not.toContain(tokens.refresh_token);
    expect(JSON.stringify(privateData)).not.toContain(callback.get('code'));
  });

  test('MCP OAuth refresh preserves consent, mutation receipts and rate state', async ({ appPage: page, baseURL }) => {
    const bearer = await mcp.setup(page);
    const flow = await oauth.start(page, baseURL);
    const callback = await oauth.decide(page, flow, { workspaces: [bearer.workspace_id] });
    const exchanged = await flow.exchange(callback.get('code'));
    expect(exchanged.status()).toBe(200);
    const original = await exchanged.json();
    const args = { workspace_id: bearer.workspace_id, operation_id: mcp.randomUUID(), name: 'OAuth-created project' };
    const created = await flow.call(original.access_token, 'create_project', args);
    const escalation = await flow.refresh(original.refresh_token, { scope: 'workspace.admin sharing.links' });
    expect(escalation.status()).toBe(400);
    expect((await escalation.json()).error).toBe('invalid_scope');
    const refreshed = await flow.refresh(original.refresh_token);
    expect(refreshed.status(), await refreshed.text()).toBe(200);
    const next = await refreshed.json();
    expect(next.access_token).not.toBe(original.access_token);
    expect(next.refresh_token).not.toBe(original.refresh_token);
    expect(next.scope.split(' ').sort()).toEqual(['core.read', 'core.write']);
    expect(await flow.call(next.access_token, 'create_project', args)).toEqual(created);
    const details = await mcp.db("print(json.dumps({'policies':MCPAccessPolicy.objects.filter(oauth_code__isnull=False).count(),'receipts':MCPMutationReceipt.objects.filter(policy__oauth_code__isnull=False).count(),'requests':MCPAccessPolicy.objects.get(oauth_code__isnull=False).rate_count}))");
    expect(details).toEqual({ policies: 1, receipts: 1, requests: 2 });
    const replay = await flow.refresh(original.refresh_token);
    expect(replay.status()).toBe(400);
    expect((await flow.rpc(next.access_token, 'get_me')).status()).toBe(401);
    expect((await flow.rpc(original.access_token, 'get_me')).status()).toBe(401);
  });

  test('MCP OAuth validates PKCE, redirect and resource binding and revokes token families', async ({ appPage: page, baseURL }) => {
    const bearer = await mcp.setup(page);
    const flow = await oauth.start(page, baseURL);
    const callback = await oauth.decide(page, flow, { workspaces: [bearer.workspace_id] });
    for (const extra of [{ code_verifier: 'x'.repeat(64) }, { redirect_uri: 'https://attacker.invalid/callback' }, { resource: `${baseURL}/other-resource` }]) {
      const invalid = await flow.exchange(callback.get('code'), extra);
      expect(invalid.status()).toBe(400);
    }
    const response = await flow.exchange(callback.get('code'));
    expect(response.status()).toBe(200);
    const tokens = await response.json();
    expect((await flow.call(tokens.access_token, 'get_me')).username).toBe('demo');
    const wrongHost = await page.request.post(`${baseURL.replace('localhost', '127.0.0.1')}/mcp`, { headers: { Authorization: `Bearer ${tokens.access_token}` }, data: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    expect(wrongHost.status()).toBe(401);
    expect((await flow.revoke(tokens.refresh_token)).status()).toBe(200);
    expect((await flow.rpc(tokens.access_token, 'get_me')).status()).toBe(401);
    expect((await flow.refresh(tokens.refresh_token)).status()).toBe(400);
  });

  test('MCP OAuth consent rejects forged workspaces, extra scopes and missing CSRF', async ({ appPage: page, baseURL }) => {
    const bearer = await mcp.setup(page);
    const flow = await oauth.start(page, baseURL, { scope: 'core.read' });
    await page.goto(flow.url);
    const csrf = await page.locator('input[name="csrfmiddlewaretoken"]').inputValue();
    const missing = await page.request.post(flow.url, { form: { decision: 'allow', workspace: bearer.workspace_id, capability: 'core.read' }, maxRedirects: 0 });
    expect(missing.status()).toBe(403);
    for (const extra of [{ workspace: bearer.foreign_workspace_id, capability: 'core.read' }, { workspace: bearer.workspace_id, capability: 'workspace.admin' }, { capability: 'core.read' }]) {
      const bad = await page.request.post(flow.url, { form: { csrfmiddlewaretoken: csrf, decision: 'allow', ...extra }, maxRedirects: 0 });
      expect(bad.status(), await bad.text()).toBe(400);
    }
    expect(await mcp.db("from django_mcpz.oauth.models import AuthorizationCode\nprint(json.dumps(AuthorizationCode.objects.count()))")).toBe(0);
    const denied = await oauth.decide(page, flow, { decision: 'deny', caps: [] });
    expect(denied.get('error')).toBe('access_denied');
    expect(denied.has('code')).toBe(false);
  });

  test('MCP OAuth connections disconnect immediately and cannot revoke another user grant', async ({ appPage: page, baseURL }) => {
    const bearer = await mcp.setup(page);
    const flow = await oauth.start(page, baseURL);
    const callback = await oauth.decide(page, flow, { workspaces: [bearer.workspace_id] });
    const response = await flow.exchange(callback.get('code'));
    expect(response.status()).toBe(200);
    const tokens = await response.json();
    const policyId = await mcp.db("print(json.dumps(MCPAccessPolicy.objects.get(oauth_code__isnull=False).pk))");
    await page.goto('/profile/');
    await page.getByRole('link', { name: 'Assistant connections', exact: true }).click();
    await expect(page.locator(`[data-oauth-policy="${policyId}"]`)).toContainText('Test assistant');
    await page.getByRole('button', { name: 'Disconnect', exact: true }).click();
    await expect(page.getByText('No assistant connections.', { exact: true })).toBeVisible();
    expect((await flow.rpc(tokens.access_token, 'get_me')).status()).toBe(401);
    expect((await flow.refresh(tokens.refresh_token)).status()).toBe(400);
    await page.goto('/');
    await signInAs(page, 'pm2');
    await page.goto('/accounts/mcp/');
    const csrf = await page.locator('meta[name="csrf-token"]').getAttribute('content');
    const foreign = await page.request.post('/accounts/mcp/', { form: { csrfmiddlewaretoken: csrf, policy_id: policyId }, maxRedirects: 0 });
    expect(foreign.status()).toBe(404);
  });

  test('MCP OAuth refresh can narrow scopes but cannot restore removed permissions', async ({ appPage: page, baseURL }) => {
    const bearer = await mcp.setup(page);
    const flow = await oauth.start(page, baseURL);
    const callback = await oauth.decide(page, flow, { workspaces: [bearer.workspace_id] });
    const original = await (await flow.exchange(callback.get('code'))).json();
    const response = await flow.refresh(original.refresh_token, { scope: 'core.read' });
    expect(response.status()).toBe(200);
    const narrowed = await response.json();
    expect(narrowed.scope).toBe('core.read');
    expect((await flow.call(narrowed.access_token, 'get_me')).capabilities).toEqual(['core.read']);
    const denied = await flow.rpc(narrowed.access_token, 'create_project', { workspace_id: bearer.workspace_id, operation_id: mcp.randomUUID(), name: 'Not permitted' });
    expect((await denied.json()).error.message).toContain('Unknown tool');
    expect((await flow.refresh(narrowed.refresh_token, { scope: 'core.read core.write' })).status()).toBe(400);
  });

  test('MCP OAuth enforces expiry, user deactivation and current membership after consent', async ({ appPage: page, baseURL }) => {
    const bearer = await mcp.setup(page);
    const flow = await oauth.start(page, baseURL, { scope: null });
    const callback = await oauth.decide(page, flow, { workspaces: [bearer.workspace_id] });
    let tokens = await (await flow.exchange(callback.get('code'))).json();
    await mcp.db("from django_mcpz.oauth.models import AccessToken\nAccessToken.objects.update(expires_at=timezone.now()-timedelta(seconds=1))\nprint('null')");
    expect((await flow.rpc(tokens.access_token, 'get_me')).status()).toBe(401);
    const refreshed = await flow.refresh(tokens.refresh_token);
    expect(refreshed.status()).toBe(200);
    tokens = await refreshed.json();
    await mcp.db("get_user_model().objects.filter(username='demo').update(is_active=False)\nprint('null')");
    expect((await flow.rpc(tokens.access_token, 'get_me')).status()).toBe(401);
    expect((await flow.refresh(tokens.refresh_token)).status()).toBe(400);
    await mcp.db("get_user_model().objects.filter(username='demo').update(is_active=True)\nMembership.objects.filter(user__username='demo').delete()\nprint('null')");
    expect((await flow.call(tokens.access_token, 'list_workspaces')).items).toEqual([]);
    expect((await (await flow.rpc(tokens.access_token, 'list_projects', { workspace_id: bearer.workspace_id })).json()).error.message).toContain('Unknown tool');
  });

  test('MCP OAuth grants cannot share bearer cursors or replay another consent grant', async ({ appPage: page, baseURL }) => {
    const bearer = await mcp.setup(page);
    const cursor = (await bearer.call('list_tasks', { ...bearer.scope, limit: 1 })).next_cursor;
    const first = await oauth.start(page, baseURL);
    const firstCode = await oauth.decide(page, first, { workspaces: [bearer.workspace_id] });
    const firstTokens = await (await first.exchange(firstCode.get('code'))).json();
    const rejected = await first.rpc(firstTokens.access_token, 'list_tasks', { ...bearer.scope, limit: 1, cursor });
    expect(JSON.stringify(await rejected.json())).toContain('Cursor does not match');
    const args = { ...bearer.scope, operation_id: mcp.randomUUID(), name: 'Distinct consent' };
    const created = await first.call(firstTokens.access_token, 'create_project', args);
    const second = await oauth.start(page, baseURL);
    const secondCode = await oauth.decide(page, second, { workspaces: [bearer.workspace_id] });
    const secondTokens = await (await second.exchange(secondCode.get('code'))).json();
    const other = await second.call(secondTokens.access_token, 'create_project', args);
    expect(other.item.id).not.toBe(created.item.id);
  });

  test('MCP OAuth operator revocation and cleanup preserve active grant families', async ({ appPage: page, baseURL }) => {
    const bearer = await mcp.setup(page);
    const flow = await oauth.start(page, baseURL);
    const callback = await oauth.decide(page, flow, { workspaces: [bearer.workspace_id] });
    const tokens = await (await flow.exchange(callback.get('code'))).json();
    const command = (...args) => promisify(execFile)('uv', ['run', 'python', 'src/manage.py', 'mcp_access', ...args], { cwd: path.resolve(__dirname, '../..'), env: djangoEnv() });
    await mcp.db("from django_mcpz.oauth.models import AuthorizationCode\nAuthorizationCode.objects.update(expires_at=timezone.now()-timedelta(minutes=1))\nprint('null')");
    await command('cleanup');
    expect((await flow.call(tokens.access_token, 'get_me')).username).toBe('demo');
    const policy = await mcp.db("print(json.dumps(MCPAccessPolicy.objects.get(oauth_code__isnull=False).pk))");
    const listed = await command('oauth-list');
    expect(listed.stdout).toContain('Test assistant');
    expect(listed.stdout).not.toContain(tokens.access_token);
    await command('oauth-revoke', String(policy));
    expect((await flow.rpc(tokens.access_token, 'get_me')).status()).toBe(401);
    expect((await flow.refresh(tokens.refresh_token)).status()).toBe(400);
    await command('cleanup');
    expect(await mcp.db("from django_mcpz.oauth.models import AuthorizationCode\nprint(json.dumps(AuthorizationCode.objects.count()))")).toBe(0);
  });

  test('MCP OAuth migration preserves existing bearer policies and mutation receipts', async ({ appPage: page }) => {
    const bearer = await mcp.setup(page);
    const args = { ...bearer.scope, operation_id: mcp.randomUUID(), name: 'Before OAuth migration' };
    const result = await bearer.call('create_project', args);
    const migrated = await mcp.db(`
from django.core.management import call_command
from django.db import connection
from django.db.migrations.executor import MigrationExecutor
try:
    call_command('migrate','data','0033',interactive=False,verbosity=0)
    apps=MigrationExecutor(connection).loader.project_state([('data','0033_mcpaccesspolicy_mcpmutationreceipt')]).apps
    receipt=apps.get_model('data','MCPMutationReceipt').objects.get(operation_id='${args.operation_id}')
    legacy_token=receipt.token_id
finally:
    call_command('migrate','data',interactive=False,verbosity=0)
print(json.dumps({'token':legacy_token,'policy':MCPMutationReceipt.objects.get(operation_id='${args.operation_id}').policy.token_id}))`);
    expect(migrated).toEqual({ token: bearer.token_id, policy: bearer.token_id });
    expect(await bearer.call('create_project', args)).toEqual(result);
  });

  test('MCP OAuth consent is translated and preserves CSRF and anti-framing headers', async ({ appPage: page, baseURL }) => {
    const flow = await oauth.start(page, baseURL);
    await page.context().addCookies([{ name: 'django_language', value: 'de', url: baseURL }]);
    const response = await page.goto(flow.url);
    expect(response.status()).toBe(200);
    expect(response.headers()['content-security-policy']).toContain("frame-ancestors 'none'");
    expect(response.headers()['x-frame-options']).toBe('DENY');
    expect(response.headers()['cache-control']).toBe('no-store');
    expect(response.headers()['referrer-policy']).toBe('same-origin');
    await expect(page.locator('html')).toHaveAttribute('lang', 'de');
    await expect(page.getByRole('heading', { name: 'Assistent verbinden' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Zugriff erlauben' })).toBeVisible();
  });

  test('MCP discovers all 76 typed tools and initializes without sessions', async ({ appPage: page }) => {
    const api = await mcp.setup(page);
    const initialized = await api.rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
    expect(initialized.status()).toBe(200);
    expect(initialized.headers()['mcp-session-id']).toBeUndefined();
    const response = await api.rpc('tools/list');
    expect(response.status()).toBe(200);
    const tools = (await response.json()).result.tools;
    expect(tools.map(t => t.name).sort()).toEqual([...mcp.expectedTools].sort());
    for (const tool of tools) {
      expect(tool.inputSchema.additionalProperties).toBe(false);
      expect(tool.outputSchema.type).toBe('object');
    }
  });

  test('MCP task mutations commit, cascade, replay and reject stale or foreign inputs atomically', async ({ appPage: page }) => {
    const api = await mcp.setup(page);
    const projects = await api.call('list_projects', api.scope);
    const project = projects.items[0];
    const people = await api.call('list_people', api.scope);
    const args = { ...api.scope, operation_id: mcp.randomUUID(), project_id: project.id, title: 'MCP task', start: '2030-01-01', end: '2030-01-03', assignee_ids: [people.items[0].id] };
    const created = await api.call('create_task', args);
    expect(created.item.title).toBe('MCP task');
    expect((await api.call('create_task', args))).toEqual(created);
    const changedPayload = await api.raw('create_task', { ...args, title: 'different' });
    expect(JSON.stringify(changedPayload)).toContain('conflict');
    const invalid = await api.raw('update_task', { ...api.scope, operation_id: mcp.randomUUID(), id: created.item.id, if_match: created.item.revision, title: 'must roll back', assignee_ids: [999999] });
    expect(JSON.stringify(invalid)).toContain('not_found');
    expect((await api.call('get_task', { ...api.scope, id: created.item.id })).item.title).toBe('MCP task');
    const moved = await api.mutate('move_task', { id: created.item.id, if_match: created.item.revision, new_start: '2030-02-01' });
    expect(moved.item.end).toBe('2030-02-03');
    const stale = await api.raw('update_task', { ...api.scope, operation_id: mcp.randomUUID(), id: moved.item.id, if_match: created.item.revision, title: 'stale' });
    expect(JSON.stringify(stale)).toContain('conflict');
    const foreign = await api.raw('get_task', { workspace_id: api.foreign_workspace_id, id: moved.item.id });
    expect(JSON.stringify(foreign)).toContain('not_found');
    await page.reload();
    expect(await page.locator(`[data-task-id="${moved.item.id}"]`).count()).toBeGreaterThan(0);
    const removed = await api.mutate('delete_task', { id: moved.item.id, if_match: moved.item.revision });
    expect(removed.deleted_ids).toContain(moved.item.id);
    const activity = await api.call('list_activity', { ...api.scope, entity_type: 'task', entity_id: moved.item.id });
    expect(activity.items.map(e => e.action)).toContain('task.created');
  });

  test('MCP scopes tokens, ignores browser workspace and filters capabilities', async ({ appPage: page }) => {
    const api = await mcp.setup(page, { user: 'pm2', caps: ['core.read'] });
    const session = (await page.context().cookies()).find(c => c.name === 'nano_pm_sessionid').value;
    await mcp.db(`from django.contrib.sessions.backends.db import SessionStore\ns=SessionStore(session_key=${JSON.stringify(session)})\ns['active_workspace_id']=${api.workspace_id}\ns.save()\nprint('null')`);
    const workspaces = await api.call('list_workspaces');
    expect(await mcp.db(`from django.contrib.sessions.backends.db import SessionStore\nprint(json.dumps(SessionStore(session_key=${JSON.stringify(session)}).get('active_workspace_id')))`)).toBe(api.workspace_id);
    expect(workspaces.items.map(w => w.id)).toEqual([api.workspace_id]);
    expect((await api.call('list_projects', api.scope)).items).toEqual([]);
    const response = await api.rpc('tools/list');
    const names = (await response.json()).result.tools.map(t => t.name);
    expect(names).toContain('list_tasks');
    for (const forbidden of ['create_task', 'get_my_workload', 'list_memberships', 'get_public_roadmap_link']) {
      expect(names).not.toContain(forbidden);
      expect((await api.raw(forbidden, api.scope)).error.message).toContain('Unknown tool');
    }
    expect(JSON.stringify(await api.raw('list_projects', { workspace_id: api.foreign_workspace_id }))).toContain('not_found');
    expect((await api.rpc('tools/list', {}, { Origin: 'https://attacker.invalid' })).status()).toBe(403);
    await mcp.db(`Token.objects.filter(pk=${api.token_id}).update(revoked_at=timezone.now())\nprint('null')`);
    expect((await api.rpc('tools/list')).status()).toBe(401);
  });

  test('MCP rejects missing policy, expired tokens, inactive users and removed memberships', async ({ appPage: page }) => {
    for (const change of ['MCPAccessPolicy.objects.filter(token_id=TOKEN).delete()', 'Token.objects.filter(pk=TOKEN).update(expires_at=timezone.now()-timedelta(seconds=1))', 'Token.objects.filter(pk=TOKEN).update(expires_at=None)', "get_user_model().objects.filter(username='demo').update(is_active=False)"]) {
      const api = await mcp.setup(page);
      await mcp.db(`${change.replace('TOKEN', api.token_id)}\nprint('null')`);
      expect([401, 403]).toContain((await api.rpc('tools/list')).status());
      await mcp.db("get_user_model().objects.filter(username='demo').update(is_active=True)\nprint('null')");
    }
    const api = await mcp.setup(page);
    await mcp.db(`Membership.objects.filter(user__username='demo', workspace_id=${api.workspace_id}).delete()\nprint('null')`);
    expect((await api.call('list_workspaces')).items).toEqual([]);
    expect((await api.raw('list_tasks', api.scope)).error.message).toContain('Unknown tool');
  });

  test('MCP validates typed arguments, binds cursors and limits requests', async ({ appPage: page }) => {
    const api = await mcp.setup(page);
    const first = await api.call('list_tasks', { ...api.scope, limit: 2 });
    expect(first.items).toHaveLength(2);
    expect(first.next_cursor).toBeTruthy();
    const second = await api.call('list_tasks', { ...api.scope, limit: 2, cursor: first.next_cursor });
    expect(second.items.map(t => t.id).some(id => first.items.map(t => t.id).includes(id))).toBe(false);
    for (const args of [{ limit: 101 }, { workspace_id: 'wrong' }, { unexpected: true }, { cursor: first.next_cursor, search: 'other', limit: 2 }]) {
      expect((await api.raw('list_tasks', { ...api.scope, ...args })).result.isError).toBe(true);
    }
    const response = await page.request.post('/mcp', { headers: { Authorization: `Bearer ${api.token}` }, data: 'x'.repeat(131073) });
    expect(response.status()).toBe(413);
    await mcp.db(`MCPAccessPolicy.objects.filter(token_id=${api.token_id}).update(rate_count=240, rate_window=timezone.now())\nprint('null')`);
    expect((await api.rpc('tools/list')).status()).toBe(429);
  });

  test('MCP project workspace and people mutations preserve permissions and relationships', async ({ appPage: page }) => {
    const api = await mcp.setup(page);
    const me = await api.call('get_me');
    expect(me.username).toBe('demo');
    const current = (await api.call('get_workspace', api.scope)).item;
    const renamed = await api.mutate('update_workspace', { if_match: current.revision, name: 'MCP workspace', prompt_milestone_move_reason: false });
    expect(renamed.item.name).toBe('MCP workspace');
    const team = (await api.mutate('create_team', { name: 'MCP team' })).item;
    const person = (await api.mutate('create_person', { name: 'MCP person', team_ids: [team.id] })).item;
    expect((await api.call('get_person', { ...api.scope, id: person.id })).item.team_ids).toEqual([team.id]);
    const changedPerson = (await api.mutate('update_person', { id: person.id, if_match: person.revision, name: 'Changed person', team_ids: [] })).item;
    let teams = await api.call('list_teams', api.scope);
    const changedTeam = (await api.mutate('update_team', { id: team.id, if_match: teams.items.find(t => t.id === team.id).revision, name: 'Changed team' })).item;
    const project = (await api.mutate('create_project', { name: 'MCP project', description: 'Description', responsible_person_ids: [person.id] })).item;
    expect(project.public_roadmap_visible).toBe(false);
    let updated = (await api.mutate('update_project', { id: project.id, if_match: project.revision, name: 'Changed project', color: '#123456', public_roadmap_visible: true })).item;
    expect(updated.public_roadmap_visible).toBe(true);
    updated = (await api.mutate('set_project_completed', { id: project.id, if_match: updated.revision, completed: true })).item;
    expect(updated.completed_at).toBeTruthy();
    updated = (await api.mutate('set_project_completed', { id: project.id, if_match: updated.revision, completed: false })).item;
    const ordered = await api.call('list_projects', api.scope);
    await api.mutate('reorder_projects', { if_match: ordered.revision, project_ids: [...ordered.items.map(p => p.id)].reverse() });
    updated = (await api.call('get_project', { ...api.scope, id: project.id })).item;
    const destination = (await api.call('create_workspace', { name: 'Destination', operation_id: mcp.randomUUID() })).item;
    const transferArgs = { ...api.scope, operation_id: mcp.randomUUID(), id: project.id, if_match: updated.revision, target_workspace_id: destination.id };
    const transferred = await api.call('move_project_to_workspace', transferArgs);
    expect(transferred.item.workspace_id).toBe(destination.id);
    await mcp.db(`MCPAccessPolicy.objects.get(token_id=${api.token_id}).workspaces.remove(${destination.id})\nprint('null')`);
    expect(JSON.stringify(await api.raw('move_project_to_workspace', transferArgs))).toContain('not_found');
    await mcp.db(`MCPAccessPolicy.objects.get(token_id=${api.token_id}).workspaces.add(${destination.id})\nprint('null')`);
    await api.mutate('delete_project', { workspace_id: destination.id, id: project.id, if_match: transferred.item.revision });
    await api.mutate('delete_person', { id: person.id, if_match: (await api.call('get_person', { ...api.scope, id: person.id })).item.revision });
    teams = await api.call('list_teams', api.scope);
    await api.mutate('delete_team', { id: team.id, if_match: teams.items.find(t => t.id === changedTeam.id).revision });
    expect(changedPerson.name).toBe('Changed person');
  });

  test('MCP dependencies cascade, milestones enforce reasons and bulk moves are atomic', async ({ appPage: page }) => {
    const api = await mcp.setup(page);
    const project = (await api.mutate('create_project', { name: 'Schedule' })).item;
    let a = (await api.mutate('create_task', { project_id: project.id, title: 'A', start: '2030-01-01', end: '2030-01-03' })).item;
    let b = (await api.mutate('create_task', { project_id: project.id, title: 'B', start: '2030-01-01', end: '2030-01-02' })).item;
    const edge = (await api.mutate('add_dependency', { predecessor_id: a.id, successor_id: b.id, predecessor_revision: a.revision, successor_revision: b.revision })).item;
    b = (await api.call('get_task', { ...api.scope, id: b.id })).item;
    expect(b.start >= a.end).toBe(true);
    a = (await api.call('get_task', { ...api.scope, id: a.id })).item;
    const cycle = await api.raw('add_dependency', { ...api.scope, operation_id: mcp.randomUUID(), predecessor_id: b.id, successor_id: a.id, predecessor_revision: b.revision, successor_revision: a.revision });
    expect(JSON.stringify(cycle)).toContain('cycle_detected');
    const german = await api.rpc('tools/call', { name: 'add_dependency', arguments: { ...api.scope, operation_id: mcp.randomUUID(), predecessor_id: b.id, successor_id: a.id, predecessor_revision: b.revision, successor_revision: a.revision } }, { 'Accept-Language': 'de' });
    expect(JSON.stringify(await german.json())).toContain('cycle_detected');
    expect((await api.call('list_dependencies', { ...api.scope, project_id: project.id })).items).toHaveLength(1);
    let milestone = (await api.mutate('create_milestone', { project_id: project.id, task_id: b.id, title: 'Linked', date: b.end, require_move_reason: true })).item;
    expect((await api.call('get_milestone', { ...api.scope, id: milestone.id })).item.task_id).toBe(b.id);
    const noReason = await api.raw('update_milestone', { ...api.scope, operation_id: mcp.randomUUID(), id: milestone.id, if_match: milestone.revision, date: '2030-01-20' });
    expect(JSON.stringify(noReason)).toContain('reason_required');
    milestone = (await api.mutate('update_milestone', { id: milestone.id, if_match: milestone.revision, date: '2030-01-20', move_reason: 'Scope changed' })).item;
    expect((await api.call('get_task', { ...api.scope, id: b.id })).item.end).toBe('2030-01-20');
    expect((await api.call('list_milestones', { ...api.scope, project_id: project.id })).items).toHaveLength(1);
    const schedule = await api.call('get_schedule', { ...api.scope, start: '2030-01-01', end: '2030-03-01', project_ids: [project.id] });
    expect(schedule.items).toHaveLength(3);
    const before = (await api.call('get_task', { ...api.scope, id: a.id })).item;
    const invalid = await api.raw('move_tasks', { ...api.scope, operation_id: mcp.randomUUID(), targets: [{ id: a.id, if_match: before.revision }, { id: 999999, if_match: before.revision }], delta_days: 2 });
    expect(JSON.stringify(invalid)).toContain('not_found');
    expect((await api.call('get_task', { ...api.scope, id: a.id })).item.start).toBe(before.start);
    const moved = await api.mutate('move_tasks', { targets: [{ id: a.id, if_match: before.revision }], delta_days: 2 });
    expect(moved.effects.tasks.changed_count).toBeGreaterThan(0);
    await api.mutate('delete_dependency', { predecessor_id: a.id, successor_id: b.id, if_match: edge.revision });
    milestone = (await api.call('get_milestone', { ...api.scope, id: milestone.id })).item;
    await api.mutate('delete_milestone', { id: milestone.id, if_match: milestone.revision });
    expect((await api.call('get_task', { ...api.scope, id: b.id })).item.id).toBe(b.id);
  });

  test('MCP projects start as ideas and retain identity through phase changes', async ({ appPage: page }) => {
    const api = await mcp.setup(page);
    let project = (await api.mutate('create_project', { name: 'An early possibility' })).item;
    expect(project.phase).toBe('idea');
    // Projects carry no brief fields (outcome, scope, constraints, checkpoint).
    const brief = await api.raw('update_project', { ...api.scope, operation_id: mcp.randomUUID(), id: project.id, if_match: project.revision, outcome: 'Learn what users need' });
    expect(JSON.stringify(brief)).toMatch(/unknown field/i);
    for (const field of ['outcome', 'scope', 'constraints', 'checkpoint', 'checkpoint_date']) expect(project).not.toHaveProperty(field);
    const args = { ...api.scope, operation_id: mcp.randomUUID(), id: project.id, if_match: project.revision, phase: 'discovery', reason: 'Talk to users first' };
    const changed = await api.call('set_project_phase', args);
    expect(changed.item.id).toBe(project.id);
    expect(changed.item.phase).toBe('discovery');
    expect(await api.call('set_project_phase', args)).toEqual(changed);
    expect((await api.call('list_projects', { ...api.scope, phase: 'discovery' })).items.map(p => p.id)).toContain(project.id);
    await page.goto(`/projects/${project.id}/`);
    await expect(page.locator('[data-journal-entry]')).toContainText('Talk to users first');
    const completed = (await api.mutate('set_project_completed', { id: project.id, if_match: changed.item.revision, completed: true })).item;
    expect(completed.phase).toBe('completed');
    expect(completed.completed_at).not.toBeNull();
    const reopened = (await api.mutate('set_project_phase', { id: project.id, if_match: completed.revision, phase: 'parked' })).item;
    expect(reopened.completed_at).toBeNull();
    const listed = await api.rpc('tools/list');
    expect(JSON.stringify(await listed.json())).not.toContain('"create_idea"');
  });

  test('MCP member writes honor assignment and explicit self-claim permissions', async ({ appPage: page }) => {
    const pm = await mcp.setup(page);
    const project = (await pm.mutate('create_project', { name: 'Claimable' })).item;
    let task = (await pm.mutate('create_task', { project_id: project.id, title: 'Claim task', start: '2030-01-01', end: '2030-01-02' })).item;
    const member = await mcp.setup(page, { user: 'member1', caps: ['core.read', 'core.write', 'workspace.admin'] });
    const claim = await member.mutate('claim_task', { id: task.id, if_match: task.revision });
    expect(claim.item.assignee_ids).toHaveLength(1);
    const claimedProject = await member.mutate('claim_project', { id: project.id, if_match: (await member.call('get_project', { ...member.scope, id: project.id })).item.revision });
    expect(claimedProject.item.responsible_person_ids).toHaveLength(1);
    task = (await member.mutate('update_task', { id: task.id, if_match: claim.item.revision, title: 'Assigned edit' })).item;
    expect(task.title).toBe('Assigned edit');
    const all = await member.call('list_tasks', member.scope);
    const forbiddenTask = all.items.find(t => t.assignee_ids.length && !t.assignee_ids.includes(claim.item.assignee_ids[0]));
    const denied = await member.raw('delete_task', { ...member.scope, operation_id: mcp.randomUUID(), id: forbiddenTask.id, if_match: forbiddenTask.revision });
    expect(JSON.stringify(denied)).toContain('forbidden');
    expect((await member.raw('list_memberships', member.scope)).error.message).toContain('Unknown tool');
  });

  test('MCP concurrent updates and retries produce one committed result', async ({ appPage: page }) => {
    const api = await mcp.setup(page);
    const item = (await api.mutate('create_project', { name: 'Concurrency' })).item;
    const args = { ...api.scope, operation_id: mcp.randomUUID(), id: item.id, if_match: item.revision, name: 'Exactly once' };
    const [a, b] = await Promise.all([api.call('update_project', args), api.call('update_project', args)]);
    expect(a).toEqual(b);
    const competing = await Promise.all(['A', 'B'].map(name => api.raw('update_project', { ...args, operation_id: mcp.randomUUID(), if_match: a.item.revision, name })));
    expect(competing.filter(x => x.result?.isError)).toHaveLength(1);
    expect(JSON.stringify(competing)).toContain('conflict');
  });

  test('MCP workload tools preserve immutable estimates and private self-service boundaries', async ({ appPage: page }) => {
    const api = await mcp.setup(page);
    const settings = (await api.call('get_workload_settings', api.scope)).item;
    const enabled = await api.mutate('update_workload_settings', { if_match: settings.revision, workload_enabled: true, workload_pms_included: true });
    expect(enabled.item.workload_members_included).toBe(true);
    let category = (await api.mutate('create_workload_category', { name: 'MCP allocation', active: false, supports_projects: true })).item;
    category = (await api.mutate('update_workload_category', { id: category.id, if_match: category.revision, active: true })).item;
    const categories = (await api.call('list_workload_categories', api.scope)).items;
    const my = (await api.call('get_my_workload', api.scope)).item;
    const allocations = categories.filter(c => c.active).map(c => ({ category_id: c.id, percentage: c.id === category.id ? 100 : 0, projects: c.id === category.id ? [{ project_id: my.projects[0].id, percentage: 75 }] : [] }));
    const submitted = await api.mutate('submit_my_workload', { if_match: my.revision, allocations, checkin: true });
    expect(submitted.item.allocations.find(a => a.category_id === category.id).percentage).toBe(100);
    const reviewed = await api.mutate('review_my_workload', { if_match: submitted.state.revision });
    expect(reviewed.item.id).not.toBe(submitted.item.id);
    const snoozed = await api.mutate('snooze_my_workload_checkin', { if_match: reviewed.state.revision });
    expect(snoozed.item.snoozed_until).toBeTruthy();
    expect((await api.call('list_workload_reports', api.scope)).items).toHaveLength(2);
    expect((await api.call('get_workload_report', { ...api.scope, id: submitted.item.id })).item.id).toBe(submitted.item.id);
    expect((await api.call('get_workload_overview', api.scope)).reported).toBe(1);
    const membership = (await api.call('list_memberships', api.scope)).items.find(m => m.user_label === 'member1');
    const participation = await api.mutate('set_workload_participation', { id: membership.id, if_match: membership.revision, value: 'exempt' });
    expect(participation.item.workload_participation).toBe('exempt');
    const member = await mcp.setup(page, { user: 'member1', caps: ['workload.self'] });
    expect(JSON.stringify(await member.raw('get_my_workload', member.scope))).toContain('feature_disabled');
    expect(JSON.stringify(await member.raw('get_workload_report', { ...member.scope, id: submitted.item.id }))).toContain('not_found');
    const readOnly = await mcp.setup(page, { caps: ['core.read'] });
    expect((await readOnly.raw('list_workload_reports', readOnly.scope)).error.message).toContain('Unknown tool');
    await api.mutate('delete_workload_category', { id: category.id, if_match: category.revision });
    const historical = (await api.call('get_workload_report', { ...api.scope, id: submitted.item.id })).item;
    expect(historical.allocations.find(a => a.category_label === 'MCP allocation')).toMatchObject({ category_id: null, percentage: 100 });
  });

  test('MCP sharing links and role mutations are explicit, redacted and replay-safe', async ({ appPage: page }) => {
    const api = await mcp.setup(page);
    const members = (await api.call('list_memberships', api.scope)).items;
    const own = members.find(m => m.user_label === 'demo');
    const last = await api.raw('set_member_role', { ...api.scope, operation_id: mcp.randomUUID(), id: own.id, if_match: own.revision, role: 'member' });
    expect(JSON.stringify(last)).toContain('last PM');
    const member = members.find(m => m.user_label === 'member1');
    const promoted = await api.mutate('set_member_role', { id: member.id, if_match: member.revision, role: 'pm' });
    expect(promoted.item.role).toBe('pm');
    const person = (await api.call('list_people', api.scope)).items.find(p => !p.linked);
    const invite = await api.mutate('create_person_invite', { id: person.id, if_match: person.revision });
    expect(invite.url).toContain('/invite/');
    const initial = (await api.call('get_public_roadmap_settings', api.scope)).item;
    let roadmap = await api.mutate('update_public_roadmap_settings', { if_match: initial.revision, enabled: true, title: 'MCP roadmap' });
    const original = await api.call('get_public_roadmap_link', api.scope);
    const args = { ...api.scope, operation_id: mcp.randomUUID(), if_match: roadmap.item.revision };
    const rotated = await api.call('rotate_public_roadmap_link', args);
    expect(rotated.url).not.toBe(original.url);
    expect(await api.call('rotate_public_roadmap_link', args)).toEqual(rotated);
    expect((await page.request.get(original.url)).status()).toBe(404);
    roadmap = await api.call('get_public_roadmap_settings', api.scope);
    await api.mutate('rotate_public_roadmap_link', { if_match: roadmap.item.revision });
    expect(JSON.stringify(await api.raw('rotate_public_roadmap_link', args))).toContain('conflict');
    const project = (await api.call('list_projects', api.scope)).items[0];
    await api.mutate('set_my_project_subscription', { id: project.id, if_match: project.revision, subscribed: true });
    expect((await api.call('list_my_project_subscriptions', api.scope)).items).toHaveLength(1);
    await api.mutate('set_my_project_subscription', { id: project.id, if_match: project.revision, subscribed: false });
    expect((await api.call('list_my_project_subscriptions', api.scope)).items).toHaveLength(0);
    const notification = (await api.call('get_notification_settings', api.scope)).item;
    const changed = await api.mutate('update_notification_settings', { if_match: notification.revision, events: ['milestone.moved'], subscriber_domains: ['example.com'] });
    expect(changed.item.events).toEqual(['milestone.moved']);
    expect((await api.call('list_notification_deliveries', api.scope)).items).toEqual([]);
    const secretChecks = await mcp.db(`w=Workspace.objects.get(pk=${api.workspace_id})\nprint(json.dumps({'receipts':list(MCPMutationReceipt.objects.values_list('result', flat=True)), 'token':w.public_roadmap_token}))`);
    expect(JSON.stringify(secretChecks.receipts)).not.toContain(secretChecks.token);
    const core = await mcp.setup(page, { caps: ['core.read', 'core.write'] });
    for (const tool of ['get_public_roadmap_link', 'create_person_invite']) expect((await core.raw(tool, core.scope)).error.message).toContain('Unknown tool');
    const activity = await core.call('list_activity', core.scope);
    expect(JSON.stringify(activity)).not.toContain(secretChecks.token);
  });

  test('MCP GitLab tools use cached data, stable revisions and queued sync without exposing credentials', async ({ appPage: page }) => {
    const api = await mcp.setup(page);
    const ids = await mcp.db(`
w=Workspace.objects.get(pk=${api.workspace_id})
c=GitLabConnection.objects.create(workspace=w,instance_url='https://gitlab.example.com',token_ciphertext='never-return-this',enabled=True)
projects=list(Project.objects.filter(workspace=w).order_by('id'))
i=GitLabIssue.objects.create(connection=c,gitlab_project_id=1,iid=1,title='MCP cached issue',owner=projects[0],web_url='https://gitlab.example.com/p/-/issues/1')
print(json.dumps({'issue':i.pk,'source':projects[0].pk,'target':projects[1].pk}))`);
    const listed = (await api.call('list_gitlab_issues', api.scope)).items[0];
    let issue = (await api.call('get_gitlab_issue', { ...api.scope, id: ids.issue })).item;
    expect(listed.revision).toBe(issue.revision);
    const binding = (await api.call('get_project_gitlab_binding', { ...api.scope, id: ids.source })).item;
    await api.mutate('update_project_gitlab_binding', { id: ids.source, if_match: binding.revision, prefix: 'MCP', collect: true });
    issue = (await api.mutate('transfer_gitlab_issue', { id: ids.issue, if_match: issue.revision, project_id: ids.target })).item;
    expect(issue.owner_id).toBe(ids.target);
    let connection = (await api.call('get_gitlab_connection', api.scope)).item;
    expect(JSON.stringify(connection)).not.toContain('never-return-this');
    connection = (await api.mutate('request_gitlab_sync', { if_match: connection.revision })).item;
    const workflow = await api.mutate('update_gitlab_workflow', { if_match: connection.revision, in_progress_labels: ['Doing'], done_labels: ['Done'], not_started_labels: ['Ready'], fallback: 'unclassified' });
    expect(workflow.item.workflow['in-progress']).toEqual(['Doing']);
  });

  test('MCP and OAuth are available without opt-in and operator credentials remain restricted', async ({ appPage: page }) => {
    expect((await page.request.post('/mcp', { data: {} })).status()).toBe(401);
    for (const path of ['/.well-known/oauth-protected-resource/mcp', '/.well-known/oauth-authorization-server/oauth', '/accounts/mcp/']) {
      expect((await page.request.get(path)).status()).toBe(200);
    }
    for (const path of ['/oauth/token', '/oauth/register', '/oauth/revoke']) {
      expect((await page.request.get(path)).status()).toBe(405);
    }
    await page.goto('/profile/');
    await expect(page.getByRole('link', { name: 'Assistant connections', exact: true })).toBeVisible();
    const ws = await mcp.db("print(json.dumps(Membership.objects.get(user__username='demo').workspace_id))");
    const command = (...args) => promisify(execFile)('uv', ['run', 'python', 'src/manage.py', 'mcp_access', ...args], { cwd: path.resolve(__dirname, '../..'), env: djangoEnv() });
    const { stdout } = await command('create', 'Playwright operator', '--user', 'demo', '--workspace', String(ws), '--capability', 'core.read', '--expires-in-days', '1');
    const credential = stdout.trim();
    expect(credential).toMatch(/^mcp_/);
    const result = await page.request.post('/mcp', { headers: { Authorization: `Bearer ${credential}` }, data: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
    expect(result.status()).toBe(200);
    expect((await result.json()).result.tools.map(t => t.name)).not.toContain('create_task');
    const tokenId = await mcp.db("print(json.dumps(Token.objects.get(name='Playwright operator').pk))");
    await command('configure', String(tokenId), '--workspace', String(ws), '--capability', 'core.read', '--capability', 'core.write');
    await command('revoke', String(tokenId));
    await command('cleanup');
    expect(await mcp.db(`print(json.dumps(Token.objects.filter(pk=${tokenId}).exists()))`)).toBe(false);
  });

  test('MCP oversized mutation results roll back state, activity and retry receipts together', async ({ appPage: page }) => {
    const api = await mcp.setup(page);
    const ids = await mcp.db(`
p=Project.objects.filter(workspace_id=${api.workspace_id}).first()
from datetime import date
objects=Task.objects.bulk_create([Task(project=p,title=f'Oversized {i}',description='x'*20000,start=date(2030,1,1),end=date(2030,1,2)) for i in range(20)])
print(json.dumps([o.pk for o in objects]))`);
    const targets = [];
    for (const id of ids) targets.push({ id, if_match: (await api.call('get_task', { ...api.scope, id })).item.revision });
    const operation = mcp.randomUUID();
    const response = await api.raw('move_tasks', { ...api.scope, operation_id: operation, targets, delta_days: 2 });
    expect(JSON.stringify(response)).toContain('Result too large');
    const state = await mcp.db(`print(json.dumps({'starts':list(Task.objects.filter(pk__in=${JSON.stringify(ids)}).values_list('start',flat=True)), 'events':ActivityEvent.objects.filter(action='tasks.bulk_moved').count(), 'receipts':MCPMutationReceipt.objects.filter(operation_id='${operation}').count()},default=str))`);
    expect(new Set(state.starts)).toEqual(new Set(['2030-01-01']));
    expect(state.events).toBe(0);
    expect(state.receipts).toBe(0);
  });

  test('MCP retry replay rechecks current object permissions and token workspace bindings', async ({ appPage: page }) => {
    const pm = await mcp.setup(page);
    const project = (await pm.mutate('create_project', { name: 'Replay access' })).item;
    let task = (await pm.mutate('create_task', { project_id: project.id, title: 'Unassigned', start: '2030-01-01', end: '2030-01-02' })).item;
    const member = await mcp.setup(page, { user: 'member1', caps: ['core.read', 'core.write'] });
    const args = { ...member.scope, operation_id: mcp.randomUUID(), id: task.id, if_match: task.revision, title: 'Previously allowed' };
    task = (await member.call('update_task', args)).item;
    const others = (await pm.call('list_people', pm.scope)).items;
    const unlinked = others.find(p => !p.linked);
    await pm.mutate('update_task', { id: task.id, if_match: task.revision, assignee_ids: [unlinked.id] });
    expect(JSON.stringify(await member.raw('update_task', args))).toContain('forbidden');
    await mcp.db(`MCPAccessPolicy.objects.get(token_id=${member.token_id}).workspaces.clear()\nprint('null')`);
    expect((await member.raw('update_task', args)).error.message).toContain('Unknown tool');
  });

  test('MCP reads redact historical secrets and delivery payloads', async ({ appPage: page }) => {
    const api = await mcp.setup(page);
    await mcp.db(`
w=Workspace.objects.get(pk=${api.workspace_id})
w.teams_webhook_url='https://example.com/secret-webhook';w.save()
ActivityEvent.objects.create(workspace=w,action='workspace.updated',entity_type='workspace',entity_id=w.pk,entity_label='secret-label',changes={'teams_webhook_url':{'to':'secret-webhook'},'public_roadmap_token':{'to':'secret-roadmap'}},metadata={'email':'secret-email'})
TeamsDelivery.objects.create(workspace=w,destination_hash='x'*64,payload={'email':'secret-email'},last_error='secret-error')
print('null')`);
    const settings = await api.call('get_notification_settings', api.scope);
    expect(settings.item.configured).toBe(true);
    const deliveries = await api.call('list_notification_deliveries', api.scope);
    const history = await api.call('list_activity', api.scope);
    for (const value of [settings, deliveries, history]) expect(JSON.stringify(value)).not.toContain('secret-');
  });

  test('MCP requires bearer authentication even with a browser session', async ({ appPage: page }) => {
    const response = await page.request.post('/mcp', {
      data: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} },
    });
    expect(response.status()).toBe(401);
    expect(response.headers()['www-authenticate']).toContain('Bearer');
  });
});

test.describe('GitLab integration', () => {
  test('GitLab configuration lives inside workspace settings rather than the main navigation', async ({ appPage: page }, testInfo) => {
    const api = await fakeGitLab();
    try {
      await expect(page.locator('.drawer-side').getByRole('link', { name: 'GitLab integration', exact: true })).toHaveCount(0);
      await page.locator('.ws-settings-link').click();
      await expect(page.getByRole('heading', { name: 'Workspace settings', exact: true })).toBeVisible();
      await expect(page.getByRole('heading', { name: 'GitLab integration', exact: true })).toHaveCount(0);
      const workspaceName = await page.locator('#workspace-settings-name').inputValue();
      await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'Integrations', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'GitLab integration', exact: true })).toBeVisible();
      await connectGitLab(page, api);
      await expect(page).toHaveURL('/workspaces/settings/integrations/');
      await page.getByLabel('Done labels').fill('Ready to deploy');
      await page.getByRole('button', { name: 'Save GitLab workflow', exact: true }).click();
      await expect(page).toHaveURL('/workspaces/settings/integrations/');
      await expect(page.getByLabel('Done labels')).toHaveValue('Ready to deploy');
      await page.locator('#workspace-gitlab-settings').screenshot({ path: testInfo.outputPath('workspace-gitlab-settings.png') });
      await page.getByLabel('GitLab instance URL').fill('http://example.com');
      await page.getByRole('button', { name: 'Save GitLab connection', exact: true }).click();
      await expect(page.getByRole('heading', { name: 'Workspace settings', exact: true })).toBeVisible();
      await expect(page.locator('#workspace-gitlab-settings')).toContainText('Enter an HTTPS GitLab origin');
      await expect(page.getByLabel('GitLab instance URL')).toHaveValue('http://example.com');
      const workloadError = await page.request.post('/workspaces/workload/', {
        form: { action: 'category', name: '', csrfmiddlewaretoken: await page.locator('[name=csrfmiddlewaretoken]').first().inputValue() },
        headers: { Referer: page.url() },
      });
      expect(workloadError.status()).toBe(200);
      expect(await workloadError.text()).toContain('class="tab tab-active" aria-current="page">Workload');
      expect(await workloadError.text()).not.toContain('id="workspace-gitlab-settings"');
      await page.goto('/workspaces/gitlab/');
      await expect(page).toHaveURL('/workspaces/settings/integrations/');
      await expect(page.locator('#gitlab-connection-status')).toContainText('Connected');
      await page.getByRole('navigation', { name: 'Settings sections' }).getByRole('link', { name: 'General', exact: true }).click();
      await expect(page.locator('#workspace-settings-name')).toHaveValue(workspaceName);
      await expect(page.getByLabel('Offer a reason when moving milestones')).toBeChecked();
    } finally { await api.close(); }
  });

  test('GitLab deployment reads DJANGO-prefixed environment variables', async ({ appPage: page }) => {
    await page.goto('/workspaces/settings/integrations/');
    await expect(page.getByRole('heading', { name: 'GitLab integration', exact: true })).toBeVisible();
    const key = Buffer.alloc(32, 42).toString('base64');
    const { stdout } = await promisify(execFile)('uv', ['run', 'python', 'src/manage.py', 'shell', '-c', `
import json, os
from django.conf import settings
print(json.dumps({
    'key_from_environment': settings.GITLAB_ENCRYPTION_KEY == os.environ['DJANGO_GITLAB_ENCRYPTION_KEY'],
    'private_hosts_from_environment': settings.GITLAB_PRIVATE_HOSTS == ['gitlab.internal.example', 'gitlab.other.example'],
}))
`], {
      cwd: path.resolve(__dirname, '../..'),
      env: djangoEnv({
        DJANGO_SETTINGS_MODULE: 'config.settings',
        DJANGO_GITLAB_ENCRYPTION_KEY: key,
        DJANGO_GITLAB_PRIVATE_HOSTS: 'gitlab.internal.example, gitlab.other.example',
      }),
    });
    expect(JSON.parse(stdout.trim().split('\n').at(-1))).toEqual({
      key_from_environment: true, private_hosts_from_environment: true,
    });
  });

  test('GitLab connection protects credentials and queues synchronization', async ({ appPage: page }) => {
    const api = await fakeGitLab();
    try {
      await connectGitLab(page, api);
      await expect(page.getByLabel('GitLab API token')).toHaveValue('');
      expect(await page.content()).not.toContain('test-private-token');
      expect(await gitlabDB(`
from interfaces.gitlab.client import decrypt_token
connection = GitLabConnection.objects.get()
print(json.dumps(connection.token_ciphertext != 'test-private-token' and decrypt_token(connection.token_ciphertext) == 'test-private-token'))
`)).toBe(true);
      await page.getByRole('button', { name: 'Sync GitLab now', exact: true }).click();
      await expect(page.locator('#gitlab-sync-status')).toContainText('Queued');
      await syncGitLab();
      await page.reload();
      await expect(page.locator('#gitlab-sync-status')).toContainText('Up to date');
      expect(api.requests.every(r => r.token === 'test-private-token')).toBe(true);
      await page.getByRole('button', { name: 'Disconnect GitLab', exact: true }).click();
      await expect(page.locator('#gitlab-connection-status')).toContainText('Disconnected');
    } finally { await api.close(); }
  });

  test('GitLab prefixes collect once and preserve ownership when a completed prefix is reused', async ({ appPage: page }) => {
    const api = await fakeGitLab();
    try {
      const [oldId, newId] = await page.locator('.project-group').evaluateAll(groups => groups.map(g => Number(g.dataset.projectId)));
      api.issues = [api.issue(1, ' Portal : Login'), api.issue(2, 'Portal Admin: Not a match'),
        api.issue(3, 'Portal: Closed work', { state: 'closed' }),
        api.issue(1, 'Portal: Other repository', { project_id: 102 })];
      await connectGitLab(page, api);
      await bindGitLab(page, oldId, 'portal');
      await syncGitLab();
      await page.reload();
      await expect(gitlabRows(page)).toHaveCount(3);
      await syncGitLab(); await page.reload();
      await expect(gitlabRows(page)).toHaveCount(3);
      api.issues[0].title = 'Different title';
      await postForm(page, `/projects/${oldId}/set-completed/`, {});
      await bindGitLab(page, newId, 'portal');
      // Old creation date deliberately: no dated handover.
      api.issues.push(api.issue(4, 'Portal: Previously undiscovered'));
      await syncGitLab(); await page.reload();
      await expect(gitlabRows(page)).toHaveCount(1);
      await expect(gitlabRows(page)).toContainText('Previously undiscovered');
      await page.goto(`/projects/${oldId}/?tab=gitlab`);
      await expect(gitlabRows(page)).toHaveCount(3);
      await expect(page.locator('#gitlab-issues')).toContainText('Different title');
      await expect(page.locator('#gitlab-issues')).toContainText('Prefix changed');
      expect(await postForm(page, `/projects/${oldId}/set-completed/`, {})).toBe(409);
      await page.reload();
      await expect(page.locator('#project-detail-page')).toContainText('Completed');
      await postForm(page, '/projects/toggle-completed/', {});
      await page.goto('/'); await page.locator(`#proj-${oldId} .swatch`).click();
      await expect(page.locator('#project-popover [role=alert]')).toContainText('Disable collection');
      await expect(page.locator('#pp-toggle-complete')).toBeDisabled();
    } finally { await api.close(); }
  });

  test('GitLab label mappings are workspace-wide while projects only configure prefix collection', async ({ appPage: page }) => {
    const api = await fakeGitLab();
    try {
      const ids = await page.locator('.project-group').evaluateAll(groups => groups.map(g => Number(g.dataset.projectId)));
      api.issues = [
        api.issue(1, 'Portal: Shared workflow', { labels: ['Developing'] }),
        api.issue(2, 'Reports: Shared workflow', { labels: ['Ready'] }),
      ];
      await connectGitLab(page, api);
      await page.getByLabel('In-progress labels').fill('Developing');
      await page.getByLabel('Done labels').fill('Ready');
      await page.getByRole('button', { name: 'Save GitLab workflow', exact: true }).click();
      const workspaceId = await gitlabDB('print(json.dumps(GitLabConnection.objects.get().workspace_id))');
      await bindGitLab(page, ids[0], 'Portal');
      await expect(page.getByLabel('In-progress labels')).toHaveCount(0);
      await expect(page.getByLabel('Done labels')).toHaveCount(0);
      await expect(page.getByLabel('Not-started labels')).toHaveCount(0);
      await expect(page.getByLabel('Override workspace workflow')).toHaveCount(0);
      await expect(page.getByLabel('Unmatched issue state')).toHaveCount(0);
      await page.getByText('GitLab project settings', { exact: true }).click();
      await page.getByRole('link', { name: 'GitLab workflow', exact: true }).click();
      await expect(page).toHaveURL('/workspaces/settings/integrations/');
      await expect(page.getByLabel('Done labels')).toHaveValue('Ready');
      await bindGitLab(page, ids[1], 'Reports');
      // Old clients must not be able to persist a project-specific mapping.
      expect(await postForm(page, `/projects/${ids[0]}/gitlab/`, {
        prefix: 'Portal', collect: 'on', override_workflow: 'on',
        in_progress_labels: '', done_labels: 'Developing', fallback: 'done',
      })).toBe(200);
      await syncGitLab();
      await page.goto(`/projects/${ids[0]}/?tab=gitlab`);
      await expect(gitlabRows(page)).toHaveAttribute('data-state', 'in-progress');
      await page.goto(`/projects/${ids[1]}/?tab=gitlab`);
      await expect(gitlabRows(page)).toHaveAttribute('data-state', 'done');
      await page.goto('/workspaces/settings/integrations/');
      await expect(page.getByLabel('Done labels')).toHaveValue('Ready');
      await page.getByLabel('Done labels').fill('Developing');
      await page.getByRole('button', { name: 'Save GitLab workflow', exact: true }).click();
      await syncGitLab();
      await page.goto(`/projects/${ids[0]}/?tab=gitlab`);
      await expect(gitlabRows(page)).toHaveAttribute('data-state', 'done');
      await page.goto(`/projects/${ids[1]}/?tab=gitlab`);
      await expect(gitlabRows(page)).toHaveAttribute('data-state', 'unclassified');
      expect(await postForm(page, '/workspaces/', { name: 'Independent workflow workspace' })).toBe(200);
      await connectGitLab(page, api);
      await expect(page.getByLabel('In-progress labels')).toHaveValue('In Development');
      await expect(page.getByLabel('Done labels')).toHaveValue('Next Deployment');
      expect(await postForm(page, `/workspaces/${workspaceId}/switch/`, {})).toBe(200);
      await page.goto('/workspaces/settings/integrations/');
      await expect(page.getByLabel('Done labels')).toHaveValue('Developing');
    } finally { await api.close(); }
  });

  test('GitLab workspace-only workflow migration preserves mappings and queues legacy overrides for refresh', async ({ appPage: page }) => {
    const api = await fakeGitLab();
    try {
      const id = await page.locator('.project-group').first().getAttribute('data-project-id');
      api.issues = [api.issue(1, 'Portal: Existing ownership', { labels: ['In Development'] })];
      await connectGitLab(page, api); await bindGitLab(page, id, 'Portal'); await syncGitLab();
      const result = await gitlabDB(`
from datetime import timedelta
from django.core.management import call_command
from django.db import connection
from django.db.migrations.executor import MigrationExecutor
from django.utils import timezone
call_command('migrate', 'data', '0031', interactive=False, verbosity=0)
legacy = MigrationExecutor(connection).loader.project_state([('data', '0031_gitlabconnection_gitlabissue_gitlabissueevent_and_more')]).apps
legacy.get_model('data', 'GitLabProjectBinding').objects.filter(project_id=${id}).update(workflow={
    'in-progress': [], 'done': ['In Development'], 'not-started': [], 'fallback': 'unclassified',
})
source = GitLabConnection.objects.get()
previous_revision = source.revision
previous_mapping = source.workflow
GitLabConnection.objects.filter(pk=source.pk).update(needs_backfill=False, next_run=timezone.now() + timedelta(hours=1))
GitLabIssue.objects.update(state='done')
call_command('migrate', 'data', '0032', interactive=False, verbosity=0)
source.refresh_from_db()
# Restore the current schema before this worker serves another fixture reset.
call_command('migrate', 'data', interactive=False, verbosity=0)
print(json.dumps({
    'queued': source.needs_backfill and source.next_run is None and source.revision > previous_revision,
    'workspace_mapping_preserved': source.workflow == previous_mapping,
    'owner': GitLabIssue.objects.get().owner_id,
}))
`);
      expect(result).toEqual({ queued: true, workspace_mapping_preserved: true, owner: Number(id) });
      await page.goto('/workspaces/settings/integrations/');
      await expect(page.locator('#gitlab-sync-status')).toContainText('Queued');
      await syncGitLab(); await page.goto(`/projects/${id}/?tab=gitlab`);
      await expect(page.getByLabel('GitLab title prefix')).toHaveValue('Portal');
      await expect(gitlabRows(page)).toHaveAttribute('data-state', 'in-progress');
      await expect(page.getByLabel('Done labels')).toHaveCount(0);
    } finally { await api.close(); }
  });

  test('GitLab workflow uses configurable labels and historical work cycles without inventing dates', async ({ appPage: page }) => {
    const api = await fakeGitLab();
    try {
      const projectId = await page.locator('.project-group').first().getAttribute('data-project-id');
      const date = days => new Date(Date.now() + days * 86400000).toISOString();
      api.issues = [
        api.issue(1, 'Portal: Two cycles', { labels: ['WIP', 'Ready'] }),
        api.issue(2, 'Portal: Closed', { state: 'closed', closed_at: date(-1) }),
        api.issue(3, 'Portal: Start unknown', { labels: ['WIP'] }),
      ];
      api.events['101:1:resource_label_events'] = [
        { id: 1, action: 'add', label: { name: 'WIP' }, created_at: date(-10) },
        { id: 2, action: 'add', label: { name: 'Ready' }, created_at: date(-6) },
        { id: 3, action: 'remove', label: { name: 'Ready' }, created_at: date(-5) },
        { id: 4, action: 'add', label: { name: 'Ready' }, created_at: date(-2) },
      ];
      await connectGitLab(page, api);
      await page.getByLabel('In-progress labels').fill('WIP');
      await page.getByLabel('Done labels').fill('Ready');
      await page.getByRole('button', { name: 'Save GitLab workflow', exact: true }).click();
      await bindGitLab(page, projectId, 'Portal');
      await syncGitLab(); await page.reload();
      const cycles = gitlabRows(page).filter({ hasText: 'Two cycles' });
      await expect(cycles).toHaveAttribute('data-state', 'done');
      await expect(cycles.locator('[data-start]')).toHaveCount(2);
      const intervals = await cycles.locator('[data-start]').evaluateAll(els => els.map(e => ({ start: e.dataset.start, end: e.dataset.end })));
      expect(intervals.every(i => i.start && i.end)).toBe(true);
      await expect(gitlabRows(page).filter({ hasText: 'Closed' })).toHaveAttribute('data-state', 'done');
      await expect(gitlabRows(page).filter({ hasText: 'Closed' }).locator('[data-start]')).toHaveAttribute('data-start', '');
      await expect(gitlabRows(page).filter({ hasText: 'Start unknown' })).toHaveAttribute('data-state', 'in-progress');
      await expect(gitlabRows(page).filter({ hasText: 'Start unknown' })).toContainText('Timing unknown');
      await syncGitLab(); await page.reload();
      await expect(cycles.locator('[data-start]')).toHaveCount(2);
      // Remapping replays existing historical events, not a transition at save time.
      await page.goto('/workspaces/gitlab/');
      await page.getByLabel('Done labels').fill('WIP');
      await page.getByRole('button', { name: 'Save GitLab workflow', exact: true }).click();
      await syncGitLab(); await page.goto(`/projects/${projectId}/?tab=gitlab`);
      await expect(cycles.locator('[data-start]')).toHaveCount(1);
      await expect(cycles.locator('[data-start]')).toHaveAttribute('data-start', '');
    } finally { await api.close(); }
  });

  test('GitLab workflow ignores transitions newer than its source snapshot and honors workspace rules', async ({ appPage: page }) => {
    const api = await fakeGitLab();
    try {
      const id = await page.locator('.project-group').first().getAttribute('data-project-id');
      const date = days => new Date(Date.now() + days * 86400000).toISOString();
      api.issues = [api.issue(1, 'Portal: Concurrent workflow', { labels: ['In Development'], updated_at: date(-4) })];
      api.events['101:1:resource_label_events'] = [
        { id: 1, action: 'add', label: { name: 'In Development' }, created_at: date(-5) },
        { id: 2, action: 'add', label: { name: 'Next Deployment' }, created_at: date(-3) },
      ];
      await connectGitLab(page, api); await bindGitLab(page, id, 'Portal'); await syncGitLab(); await page.reload();
      await expect(gitlabRows(page)).toHaveAttribute('data-state', 'in-progress');
      await expect(gitlabRows(page).locator('[data-end]')).toHaveAttribute('data-end', '');
      // Next snapshot catches up, producing the real finish.
      api.issues[0].labels.push('Next Deployment'); api.issues[0].updated_at = date(0);
      await syncGitLab(); await page.reload();
      await expect(gitlabRows(page)).toHaveAttribute('data-state', 'done');
      const end = await gitlabRows(page).locator('[data-end]').getAttribute('data-end');
      api.issues[0].state = 'closed'; api.issues[0].closed_at = date(-1);
      api.events['101:1:resource_state_events'] = [{ id: 3, state: 'closed', created_at: date(-1) }];
      await syncGitLab(); await page.reload();
      await expect(gitlabRows(page).locator('[data-end]')).toHaveAttribute('data-end', end);
      api.issues[0].state = 'opened'; api.issues[0].closed_at = null;
      api.events['101:1:resource_state_events'].push({ id: 4, state: 'reopened', created_at: date(0) });
      await syncGitLab(); await page.reload();
      await expect(gitlabRows(page)).toHaveAttribute('data-state', 'done');
      await page.goto('/workspaces/settings/integrations/');
      await page.getByLabel('Done labels').fill('Something else');
      await page.getByRole('button', { name: 'Save GitLab workflow', exact: true }).click();
      await syncGitLab(); await page.goto(`/projects/${id}/?tab=gitlab`);
      await expect(gitlabRows(page)).toHaveAttribute('data-state', 'in-progress');
    } finally { await api.close(); }
  });

  test('GitLab project issues show readable dates and full-size text', async ({ appPage: page }, testInfo) => {
    const api = await fakeGitLab();
    try {
      const id = await page.locator('.project-group').first().getAttribute('data-project-id');
      api.issues = [
        api.issue(1, 'Portal: Several work cycles with a longer issue title that should remain readable', { labels: ['In Development', 'Next Deployment'] }),
        api.issue(2, 'Portal: Same-day work', { labels: ['In Development', 'Next Deployment'] }),
        api.issue(3, 'Portal: Finish only', { state: 'closed', closed_at: '2025-08-04T23:30:00Z' }),
        api.issue(4, 'Portal: Ongoing work', { labels: ['In Development'] }),
        api.issue(5, 'Portal: Unknown dates', { labels: ['In Development'] }),
      ];
      api.events['101:1:resource_label_events'] = [
        { id: 1, action: 'add', label: { name: 'In Development' }, created_at: '2025-07-23T23:30:00Z' },
        { id: 2, action: 'add', label: { name: 'Next Deployment' }, created_at: '2025-07-25T01:00:00Z' },
        { id: 3, action: 'remove', label: { name: 'Next Deployment' }, created_at: '2025-07-26T08:00:00Z' },
        { id: 4, action: 'add', label: { name: 'Next Deployment' }, created_at: '2025-07-27T12:00:00Z' },
      ];
      api.events['101:2:resource_label_events'] = [
        { id: 1, action: 'add', label: { name: 'In Development' }, created_at: '2025-08-01T08:00:00Z' },
        { id: 2, action: 'add', label: { name: 'Next Deployment' }, created_at: '2025-08-01T11:00:00Z' },
      ];
      api.events['101:4:resource_label_events'] = [
        { id: 1, action: 'add', label: { name: 'In Development' }, created_at: '2025-08-06T08:00:00Z' },
      ];
      await connectGitLab(page, api); await bindGitLab(page, id, 'Portal'); await syncGitLab(); await page.reload();
      await page.locator('.lang-switch button[value="de"]').click();
      const section = page.locator('#gitlab-project');
      const cycles = gitlabRows(page).filter({ hasText: 'Several work cycles' });
      await expect(cycles).toContainText('24.07.2025 – 25.07.2025');
      await expect(cycles).toContainText('26.07.2025 – 27.07.2025');
      await expect(gitlabRows(page).filter({ hasText: 'Same-day work' }).locator('[data-start]')).toHaveText('01.08.2025');
      await expect(gitlabRows(page).filter({ hasText: 'Finish only' })).toContainText('Erledigt am 05.08.2025');
      await expect(gitlabRows(page).filter({ hasText: 'Ongoing work' })).toContainText('06.08.2025 – Laufend');
      await expect(gitlabRows(page).filter({ hasText: 'Unknown dates' })).toContainText('Zeitpunkte unbekannt');
      await expect(section.locator('[data-gitlab-summary]')).toHaveAttribute('data-total', '5');
      await expect(section.locator('[data-state="done"][data-count]')).toHaveText('3 erledigt');
      await expect(section.locator('[data-state="in-progress"][data-count]')).toHaveText('2 in Bearbeitung');
      await expect(section).not.toContainText('keine Aufwandsschätzung');
      expect(await section.innerText()).not.toMatch(/\d{4}-\d{2}-\d{2}T\d{2}:/);
      await expect(section.getByRole('columnheader', { name: 'In Projekt verschieben', exact: true })).toHaveCount(0);
      await expect(page.locator('#gitlab-issues select')).toHaveCount(0);
      for (const locator of [cycles.locator('a'), cycles.locator('[data-start]').first(), cycles.getByRole('button', { name: 'Issue-Aktionen', exact: true })]) {
        expect(await locator.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
      }
      await section.screenshot({ path: testInfo.outputPath('gitlab-issues-readable-desktop.png') });
      await page.setViewportSize({ width: 390, height: 844 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);
      const actions = cycles.getByRole('button', { name: 'Issue-Aktionen', exact: true });
      await actions.scrollIntoViewIfNeeded();
      await expect(actions).toBeVisible();
      await actions.click();
      const menu = page.getByRole('menu');
      await expect(menu).toBeVisible();
      const box = await menu.boundingBox();
      expect(box.x).toBeGreaterThanOrEqual(0);
      expect(box.x + box.width).toBeLessThanOrEqual(390);
      expect(box.y).toBeGreaterThanOrEqual(0);
      expect(box.y + box.height).toBeLessThanOrEqual(844);
      await menu.getByRole('menuitem', { name: 'In anderes Projekt verschieben …', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Issue verschieben', exact: true });
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('Several work cycles');
      expect(await dialog.getByLabel('Zielprojekt', { exact: true }).evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(16);
      expect(await dialog.locator('.modal-box').evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      await dialog.screenshot({ path: testInfo.outputPath('gitlab-move-dialog-mobile.png'), animations: 'disabled' });
      await dialog.getByRole('button', { name: 'Abbrechen', exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await expect(actions).toBeFocused();
    } finally { await api.close(); }
  });

  test('GitLab execution spans inclusive local day cells including short and finish-only work', async ({ appPage: page }) => {
    const api = await fakeGitLab();
    try {
      const projectId = await page.locator('.project-group').first().getAttribute('data-project-id');
      const day = offset => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
      const startDay = day(-5);
      const localToday = await gitlabDB(`
from django.utils import timezone
print(json.dumps(timezone.localdate().isoformat()))
`);
      const cases = [
        { name: 'Short work', start: `${startDay}T12:00:00Z`, end: `${startDay}T12:05:00Z`, first: startDay, last: startDay },
        // Both UTC timestamps fall on the next local day in Europe/Berlin.
        { name: 'UTC midnight', start: `${startDay}T23:30:00Z`, end: `${day(-4)}T00:15:00Z`, first: day(-4), last: day(-4) },
        { name: 'Several days', start: `${startDay}T12:00:00Z`, end: `${day(-3)}T15:00:00Z`, first: startDay, last: day(-3) },
        { name: 'Finish only', start: null, end: `${startDay}T23:30:00Z`, first: day(-4), last: day(-4) },
        { name: 'Still running', start: `${startDay}T12:00:00Z`, end: null, first: startDay, last: localToday },
      ];
      api.issues = cases.map((item, index) => {
        const iid = index + 1;
        const labels = !item.start ? [] : item.end ? ['Next Deployment'] : ['In Development'];
        api.events[`101:${iid}:resource_label_events`] = [
          ...(item.start ? [{ id: 1, action: 'add', label: { name: 'In Development' }, created_at: item.start }] : []),
          ...(item.end && item.start ? [{ id: 2, action: 'add', label: { name: 'Next Deployment' }, created_at: item.end }] : []),
        ];
        return api.issue(iid, `Portal: ${item.name}`, {
          labels, ...(item.start ? {} : { state: 'closed', closed_at: item.end }),
        });
      });
      await connectGitLab(page, api); await bindGitLab(page, projectId, 'Portal'); await syncGitLab();
      await page.goto('/');
      await page.locator(`[data-gitlab-summary-trigger="${projectId}"]`).click();
      await page.locator(`[data-gitlab-toggle="${projectId}"]`).click();
      await expect(page.locator('.gitlab-interval')).toHaveCount(cases.length);
      const assertDayCells = async () => {
        const ppd = Number(await page.locator('#grid-scroll').getAttribute('data-px-per-day'));
        const chartStart = await page.locator('#grid-scroll').getAttribute('data-chart-start');
        const daysBetween = (a, b) => (Date.parse(a) - Date.parse(b)) / 86400000;
        for (const item of cases) {
          const bar = page.locator(`.gitlab-interval[title^="Portal: ${item.name} ·"]`);
          const geometry = await bar.evaluate(el => ({
            x: parseFloat(el.style.left), width: parseFloat(el.style.width),
            transform: getComputedStyle(el).transform, start: el.dataset.start, end: el.dataset.end,
          }));
          expect(geometry.x, item.name).toBeCloseTo(daysBetween(item.first, chartStart) * ppd, 4);
          expect(geometry.width, item.name).toBeCloseTo((daysBetween(item.last, item.first) + 1) * ppd, 4);
          expect(geometry.transform).toBe('none');
          // Snapping must not replace unknown or exact source timestamps.
          expect(geometry.start ? Date.parse(geometry.start) : null).toBe(item.start ? Date.parse(item.start) : null);
          expect(geometry.end ? Date.parse(geometry.end) : null).toBe(item.end ? Date.parse(item.end) : null);
        }
      };
      await assertDayCells();
      await page.locator('#zoom-slider').evaluate(el => {
        el.value = el.max; el.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await expect(page.locator('#grid-scroll')).toHaveAttribute('data-px-per-day', '72');
      await assertDayCells();
    } finally { await api.close(); }
  });

  test('compact GitLab indicators reveal details on demand without adding chart rows', async ({ appPage: page }, testInfo) => {
    const api = await fakeGitLab();
    try {
      const projectId = await page.locator('.project-group').first().getAttribute('data-project-id');
      const rowCount = await page.locator('.chart-row').count();
      api.issues = [api.issue(1, 'Portal: Finished', { state: 'closed' }), api.issue(2, 'Portal: Building', { labels: ['In Development'] })];
      await connectGitLab(page, api); await bindGitLab(page, projectId, 'Portal'); await syncGitLab();
      await page.goto('/');
      const trigger = page.locator(`[data-gitlab-summary-trigger="${projectId}"]`);
      const popover = page.locator(`#gitlab-project-summary-${projectId}`);
      await expect(trigger).toBeVisible();
      await expect(trigger).toHaveText('1/2');
      await expect(trigger).toHaveAccessibleName('GitLab · 1/2 done');
      await expect(trigger.locator('svg.gitlab-icon')).toBeVisible();
      await expect(page.locator('.chart-row')).toHaveCount(rowCount);
      await expect(page.locator('.gitlab-summary, .gitlab-summary-content')).toHaveCount(0);
      await expect(popover).not.toBeVisible();
      await trigger.focus();
      await page.keyboard.press('Enter');
      await expect(popover).toBeVisible();
      await expect(trigger).toHaveAttribute('aria-expanded', 'true');
      await expect(popover.getByRole('link', { name: '1 in progress', exact: true })).toBeVisible();
      await expect(page.locator('#project-popover')).toHaveCount(0);
      await page.keyboard.press('Escape');
      await expect(popover).not.toBeVisible();
      await expect(trigger).toBeFocused();
      await Promise.all([
        page.waitForResponse(response => response.url().endsWith(`/projects/${projectId}/toggle-collapse/`)),
        page.locator(`.project-group[data-project-id="${projectId}"] .collapse-toggle`).click(),
      ]);
      await page.reload();
      await trigger.click();
      await popover.getByRole('button', { name: 'Show execution timeline', exact: true }).click();
      await expect(page.locator('.chart-row.gitlab-issue')).toHaveCount(2);
      await expect(page.locator('.chart-row.gitlab-issue').first()).toBeVisible();
      await page.reload();
      await expect(page.locator('.chart-row.gitlab-issue').first()).toBeVisible();
      await expect(popover).not.toBeVisible();
      await trigger.click();
      await popover.getByRole('button', { name: 'Hide execution timeline', exact: true }).click();
      await expect(page.locator('.chart-row.gitlab-issue')).toHaveCount(0);
      await expect(page.locator('.chart-row')).toHaveCount(rowCount);
      await page.locator('.lang-btn', { hasText: 'DE' }).click();
      await expect(trigger).toHaveText('1/2');
      await expect(trigger).toHaveAccessibleName('GitLab · 1/2 erledigt');
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await trigger.scrollIntoViewIfNeeded();
        await expect(trigger).toBeInViewport();
        const controls = trigger.locator('xpath=..');
        await expect(controls).toHaveClass(/project-create-actions/);
        const triggerBox = await trigger.boundingBox();
        const taskBox = await controls.getByRole('button', { name: 'Aufgabe hinzufügen', exact: true }).boundingBox();
        expect(triggerBox.y + triggerBox.height / 2).toBeCloseTo(taskBox.y + taskBox.height / 2, 0);
        expect(triggerBox.height).toBeGreaterThanOrEqual(24);
        expect(await trigger.evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeGreaterThanOrEqual(14);
        await page.screenshot({ path: testInfo.outputPath(`gitlab-compact-${width}.png`), fullPage: true, animations: 'disabled' });
        await trigger.click();
        await expect(popover).toBeVisible();
        const box = await popover.boundingBox();
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(width);
        expect(box.y).toBeGreaterThanOrEqual(0);
        expect(box.y + box.height).toBeLessThanOrEqual(844);
        await page.screenshot({ path: testInfo.outputPath(`gitlab-compact-popover-${width}.png`), fullPage: true, animations: 'disabled' });
        await page.keyboard.press('Escape');
        await expect(trigger).toBeFocused();
      }
    } finally { await api.close(); }
  });

  test('GitLab project summaries show issue counts and open persistent state filters', async ({ appPage: page }, testInfo) => {
    const api = await fakeGitLab();
    try {
      const ids = await page.locator('.project-group').evaluateAll(groups => groups.map(group => group.dataset.projectId));
      api.issues = [
        api.issue(1, 'Portal: Closed', { state: 'closed' }),
        api.issue(2, 'Portal: Ready to ship', { labels: ['Next Deployment'] }),
        api.issue(3, 'Portal: Building', { labels: ['In Development'] }),
        api.issue(4, 'Portal: Planned', { labels: ['Ready'] }),
        api.issue(5, 'Portal: Unknown workflow'),
        api.issue(6, 'Reports: Separate project'),
        api.issue(7, 'Unassigned: Not counted'),
      ];
      await connectGitLab(page, api);
      await page.getByLabel('Not-started labels').fill('Ready');
      await page.getByRole('button', { name: 'Save GitLab workflow', exact: true }).click();
      await bindGitLab(page, ids[0], 'Portal');
      await bindGitLab(page, ids[1], 'Reports');
      await syncGitLab();
      const requestsAfterSync = api.requests.length;
      await page.goto('/');
      const trigger = page.locator(`[data-gitlab-summary-trigger="${ids[0]}"]`);
      const summary = page.locator(`.project-group[data-project-id="${ids[0]}"] [data-gitlab-summary]`);
      await expect(trigger).toBeVisible();
      await expect(summary).not.toBeVisible();
      await trigger.click();
      await expect(summary).toBeVisible();
      await expect(summary).toHaveAttribute('data-total', '5');
      for (const [state, count] of [['done', 2], ['in-progress', 1], ['not-started', 1], ['unclassified', 1]]) {
        await expect(summary.locator(`[data-state="${state}"]`)).toHaveAttribute('data-count', String(count));
      }
      await expect(page.locator('.chart-row.gitlab-issue')).toHaveCount(0);
      await expect(page.locator(`.project-group[data-project-id="${ids[2]}"] [data-gitlab-summary]`)).toHaveCount(0);
      const collapse = page.locator(`.project-group[data-project-id="${ids[0]}"] .collapse-toggle`);
      await Promise.all([
        page.waitForResponse(response => response.url().endsWith(`/projects/${ids[0]}/toggle-collapse/`)),
        collapse.click(),
      ]);
      await expect(trigger).toBeVisible();
      await page.reload();
      await expect(trigger).toBeVisible();
      await Promise.all([
        page.waitForResponse(response => response.url().endsWith(`/projects/${ids[0]}/toggle-collapse/`)),
        collapse.click(),
      ]);
      await page.reload();
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        await trigger.scrollIntoViewIfNeeded();
        await expect(trigger).toBeInViewport();
        await page.screenshot({ path: testInfo.outputPath(`gitlab-summary-${width}.png`), fullPage: true, animations: 'disabled' });
      }
      await page.setViewportSize({ width: 1280, height: 844 });
      await trigger.click();
      await summary.getByRole('link', { name: '2 done', exact: true }).click();
      await expect(page).toHaveURL(`/projects/${ids[0]}/?tab=gitlab&gitlab_state=done#gitlab-issues`);
      await expect(gitlabRows(page)).toHaveCount(2);
      expect(await gitlabRows(page).evaluateAll(rows => rows.map(row => row.dataset.state))).toEqual(['done', 'done']);
      await page.getByRole('link', { name: 'Refresh GitLab issues', exact: true }).click();
      await expect(page).toHaveURL(`/projects/${ids[0]}/?tab=gitlab&gitlab_state=done#gitlab-issues`);
      await page.reload();
      const detailSummary = page.locator('#gitlab-project [data-gitlab-summary]');
      await expect(detailSummary).toHaveAttribute('data-total', '5');
      await expect(detailSummary.locator('[data-state="done"]')).toHaveAttribute('aria-current', 'page');
      for (const state of ['in-progress', 'not-started', 'unclassified']) {
        await detailSummary.locator(`[data-state="${state}"]`).click();
        await expect(gitlabRows(page)).toHaveCount(1);
        await expect(gitlabRows(page)).toHaveAttribute('data-state', state);
      }
      await detailSummary.getByRole('link', { name: 'All issues (5)', exact: true }).click();
      await expect(gitlabRows(page)).toHaveCount(5);
      await page.goto(`/projects/${ids[1]}/?tab=gitlab&gitlab_state=done#gitlab-issues`);
      await expect(gitlabRows(page)).toHaveCount(0);
      await expect(page.locator('#gitlab-issues')).toContainText('No GitLab issues match this filter.');
      await expect(page.locator('#gitlab-project [data-gitlab-summary]')).toHaveAttribute('data-total', '1');
      await page.goto(`/projects/${ids[0]}/?tab=gitlab&gitlab_state=invalid`);
      await expect(gitlabRows(page)).toHaveCount(5);
      await page.locator('.lang-btn', { hasText: 'DE' }).click();
      await expect(detailSummary.locator('[data-state="done"]')).toHaveText('2 erledigt');
      await detailSummary.locator('[data-state="in-progress"]').click();
      await expect(gitlabRows(page)).toHaveCount(1);
      await expect(detailSummary.locator('[data-state="in-progress"]')).toHaveAttribute('aria-current', 'page');
      for (const width of [1280, 390]) {
        await page.setViewportSize({ width, height: 844 });
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
        await page.screenshot({ path: testInfo.outputPath(`gitlab-summary-details-de-${width}.png`), fullPage: true, animations: 'disabled' });
      }
      expect(api.requests.length).toBe(requestsAfterSync);
    } finally { await api.close(); }
  });

  test('GitLab project summaries identify stale and disconnected cached counts', async ({ appPage: page }, testInfo) => {
    const api = await fakeGitLab();
    try {
      const projectId = await page.locator('.project-group').first().getAttribute('data-project-id');
      api.issues = [api.issue(1, 'Portal: Cached', { labels: ['In Development'] })];
      await connectGitLab(page, api); await bindGitLab(page, projectId, 'Portal'); await syncGitLab();
      await page.goto('/');
      const group = page.locator(`.project-group[data-project-id="${projectId}"]`);
      const trigger = group.locator('[data-gitlab-summary-trigger]');
      const icon = trigger.locator('svg.gitlab-icon');
      const popover = page.locator(`#gitlab-project-summary-${projectId}`);
      await expect(trigger).toHaveAttribute('data-cache-warning', 'false');
      const freshColor = await icon.evaluate(el => getComputedStyle(el).color);
      await expect(trigger).toHaveAttribute('title', /Last successful sync/);
      api.status = 503;
      await syncGitLab();
      await page.reload();
      await expect(trigger).toHaveAttribute('data-cache-warning', 'true');
      await expect(trigger).toHaveText('0/1');
      await expect(trigger.locator('svg')).toHaveCount(1);
      expect(await icon.evaluate(el => getComputedStyle(el).color)).not.toBe(freshColor);
      await expect(trigger).toHaveAttribute('title', /GitLab data may be stale\./);
      await expect(trigger).toHaveAccessibleDescription(/GitLab data may be stale\./);
      await trigger.click();
      await expect(popover).toContainText('GitLab data may be stale.');
      await expect(popover).toContainText('Last successful sync');
      const syncTime = await popover.locator('time').textContent();
      expect(await trigger.getAttribute('title')).toContain(syncTime);
      await page.screenshot({ path: testInfo.outputPath('gitlab-stale-icon.png'), fullPage: true, animations: 'disabled' });
      await page.goto('/workspaces/settings/integrations/');
      await page.getByRole('button', { name: 'Disconnect GitLab', exact: true }).click();
      await page.goto('/');
      await expect(trigger).toHaveAttribute('data-cache-warning', 'true');
      await expect(trigger.locator('svg')).toHaveCount(1);
      await expect(trigger).toHaveAttribute('title', /GitLab is disconnected\./);
      await expect(trigger).not.toHaveAttribute('title', /may be stale/);
      await expect(group.locator('[data-gitlab-summary]')).toHaveAttribute('data-total', '1');
      api.status = 200;
      await connectGitLab(page, api); await syncGitLab();
      await page.goto('/');
      await expect(trigger).toHaveAttribute('data-cache-warning', 'false');
      expect(await icon.evaluate(el => getComputedStyle(el).color)).toBe(freshColor);
      await gitlabDB("GitLabConnection.objects.update(last_success=None)\nprint('true')");
      await page.reload();
      await expect(trigger).toHaveAttribute('title', /No successful sync yet\./);
      await trigger.click();
      await expect(popover).toContainText('No successful sync yet.');
      await page.locator('.lang-btn', { hasText: 'DE' }).click();
      await expect(trigger).toHaveAttribute('title', /Noch keine erfolgreiche Synchronisierung\./);
      await expect(trigger).toHaveAccessibleDescription(/Die GitLab-Daten sind möglicherweise veraltet\./);
      await expect(trigger.locator('svg')).toHaveCount(1);
      await trigger.click();
      await expect(popover).toContainText('Noch keine erfolgreiche Synchronisierung.');
      await page.screenshot({ path: testInfo.outputPath('gitlab-stale-icon-de.png'), fullPage: true, animations: 'disabled' });
    } finally { await api.close(); }
  });

  test('GitLab execution overlay survives patches without changing task geometry or interactions', async ({ appPage: page }, testInfo) => {
    const api = await fakeGitLab();
    try {
      const projectId = await page.locator('.project-group').first().getAttribute('data-project-id');
      const date = days => new Date(Date.now() + days * 86400000).toISOString();
      api.issues = [api.issue(1, 'Portal: Execution', { labels: ['Next Deployment'] }), api.issue(2, 'Portal: Undated')];
      api.events['101:1:resource_label_events'] = [
        { id: 1, action: 'add', label: { name: 'In Development' }, created_at: date(-5) },
        { id: 2, action: 'add', label: { name: 'Next Deployment' }, created_at: date(-1) },
      ];
      await connectGitLab(page, api); await bindGitLab(page, projectId, 'Portal'); await syncGitLab();
      await page.goto('/');
      const before = await page.locator('.bar').evaluateAll(bars => bars.map(b => ({ id: b.id, start: b.dataset.start, end: b.dataset.end })));
      const toggle = page.locator(`[data-gitlab-toggle="${projectId}"]`);
      await expect(toggle).toHaveCount(1);
      await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      await page.locator(`[data-gitlab-summary-trigger="${projectId}"]`).click();
      await toggle.click();
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await expect(page.locator('.chart-row.gitlab-issue')).toHaveCount(2);
      await expect(page.locator('.gitlab-interval')).toHaveCount(1);
      await page.screenshot({ path: testInfo.outputPath('gitlab-overlay.png'), fullPage: true });
      await expect(page.locator('.chart-row.gitlab-issue').filter({ hasText: 'Timing unknown' })).toHaveCount(1);
      expect(await page.locator('.gitlab-timing').evaluate(el => {
        const sc = document.getElementById('grid-scroll');
        return el.getBoundingClientRect().left >= sc.getBoundingClientRect().left + parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--left-w'));
      })).toBe(true);
      // Read-only source rows must not create tasks or become draggable task bars.
      await page.locator('.gitlab-interval').click();
      expect(await page.locator('.bar').evaluateAll(bars => bars.map(b => ({ id: b.id, start: b.dataset.start, end: b.dataset.end })))).toEqual(before);
      await page.reload(); await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      await page.locator('#zoom-slider').evaluate(el => {
        el.value = el.max; el.dispatchEvent(new Event('input', { bubbles: true }));
      });
      await expect(page.locator('#grid-scroll')).toHaveAttribute('data-px-per-day', '72');
      await expect(toggle).toHaveAttribute('aria-expanded', 'true');
      // Explicitly exercise the client-side recalculation as well as initial render.
      const arrowsAligned = () => page.evaluate(() => {
        nano.recalcArrows();
        return [...document.querySelectorAll('#arrows .hit')].every(path => {
          if (getComputedStyle(path).display === 'none') return true;
          const [a, b] = path.dataset.dep.split('-');
          const svgTop = path.ownerSVGElement.getBoundingClientRect().top;
          const first = path.getPointAtLength(0), last = path.getPointAtLength(path.getTotalLength());
          const center = id => { const r = document.getElementById(`bar-${id}`).getBoundingClientRect(); return r.y + r.height / 2; };
          return Math.abs(first.y + svgTop - center(a)) < 2 && Math.abs(last.y + svgTop - center(b)) < 2;
        });
      });
      expect(await arrowsAligned()).toBe(true);
      await page.locator(`[data-gitlab-summary-trigger="${projectId}"]`).click();
      await toggle.click(); await expect(toggle).toHaveAttribute('aria-expanded', 'false');
      expect(await arrowsAligned()).toBe(true);
    } finally { await api.close(); }
  });

  test('GitLab failures preserve cached ownership and authentication can be repaired', async ({ appPage: page }) => {
    const api = await fakeGitLab();
    try {
      const projectId = await page.locator('.project-group').first().getAttribute('data-project-id');
      api.issues = [api.issue(1, 'Portal: Keep ownership')];
      await connectGitLab(page, api); await bindGitLab(page, projectId, 'Portal');
      await syncGitLab(); await page.reload();
      await expect(gitlabRows(page)).toHaveCount(1);
      await gitlabDB(`
from datetime import timedelta
from django.utils import timezone
GitLabConnection.objects.update(last_success=timezone.now() - timedelta(hours=1))
print('true')
`);
      await page.reload();
      await expect(page.locator('#gitlab-project')).toContainText('stale');
      api.status = 401;
      await syncGitLab(); await page.goto('/workspaces/gitlab/');
      await expect(page.locator('#gitlab-sync-status')).toContainText('authentication-failed');
      const count = api.requests.length;
      await syncGitLab(); expect(api.requests.length).toBe(count);
      await page.goto(`/projects/${projectId}/?tab=gitlab`);
      await expect(gitlabRows(page)).toHaveCount(1);
      await expect(page.locator('#gitlab-project')).toContainText('stale');
      api.status = 200;
      await connectGitLab(page, api); await syncGitLab();
      await page.reload();
      await expect(page.locator('#gitlab-sync-status')).toContainText('Up to date');
      await page.goto(`/projects/${projectId}/?tab=gitlab`);
      await expect(gitlabRows(page)).toHaveCount(1);
      expect(api.requests.some(r => r.query.includes('updated_after='))).toBe(true);
    } finally { await api.close(); }
  });

  test('GitLab rejects competing prefixes and manual issue transfers persist', async ({ appPage: page }) => {
    const api = await fakeGitLab();
    try {
      const ids = await page.locator('.project-group').evaluateAll(groups => groups.map(g => Number(g.dataset.projectId)));
      api.issues = [api.issue(1, 'Portal: Transfer'), api.issue(2, 'Portal: Leave this issue here')];
      await connectGitLab(page, api); await bindGitLab(page, ids[0], 'Portal'); await syncGitLab();
      await page.goto(`/projects/${ids[1]}/?tab=gitlab`);
      await page.getByText('GitLab project settings', { exact: true }).click();
      await page.getByLabel('GitLab title prefix').fill('PORTAL');
      await page.getByRole('button', { name: 'Save GitLab project settings', exact: true }).click();
      await expect(page.getByRole('alert')).toContainText('Another active project');
      await page.goto(`/projects/${ids[0]}/?tab=gitlab`);
      await expect(page.locator('#gitlab-issues select')).toHaveCount(0);
      const actions = gitlabRows(page).filter({ hasText: 'Portal: Transfer' }).getByRole('button', { name: 'Issue actions', exact: true });
      await expect(actions).toBeVisible();
      await actions.focus(); await actions.press('Enter');
      const menu = page.getByRole('menu');
      await expect(menu).toBeVisible();
      await expect(menu.getByRole('menuitem')).toBeFocused();
      await page.keyboard.press('Escape');
      await expect(menu).not.toBeVisible();
      await expect(actions).toBeFocused();
      await actions.press('Enter');
      await expect(menu).toBeVisible();
      await page.keyboard.press('Tab');
      await expect(menu).not.toBeVisible();
      const openMoveDialog = async () => {
        await actions.click();
        await menu.getByRole('menuitem', { name: 'Move to another project…', exact: true }).click();
      };
      await openMoveDialog();
      const dialog = page.getByRole('dialog', { name: 'Move issue', exact: true });
      await expect(dialog).toBeVisible();
      await expect(dialog).toContainText('Portal: Transfer');
      await expect(dialog).toContainText('API Migration');
      const destination = dialog.getByLabel('Destination project', { exact: true });
      const move = dialog.getByRole('button', { name: 'Move issue', exact: true });
      await expect(destination).toHaveValue('');
      await expect(move).toBeDisabled();
      await destination.selectOption(String(ids[1]));
      await expect(move).toBeEnabled();
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await expect(actions).toBeFocused();
      await expect(gitlabRows(page)).toHaveCount(2);
      await openMoveDialog();
      await expect(destination).toHaveValue('');
      await expect(move).toBeDisabled();
      await destination.selectOption(String(ids[1]));
      await page.keyboard.press('Escape');
      await expect(dialog).not.toBeVisible();
      await openMoveDialog();
      await expect(destination).toHaveValue('');
      await expect(move).toBeDisabled();
      await destination.selectOption(String(ids[1]));
      await expect(move).toBeEnabled();
      await destination.selectOption('');
      await expect(move).toBeDisabled();
      await destination.selectOption(String(ids[1]));
      await move.click();
      await expect(page).toHaveURL(`/projects/${ids[1]}/?tab=gitlab`);
      await syncGitLab(); await page.reload(); await expect(gitlabRows(page)).toHaveCount(1);
      await page.goto(`/projects/${ids[0]}/?tab=gitlab`); await expect(gitlabRows(page)).toHaveCount(1);
      await expect(gitlabRows(page)).toContainText('Leave this issue here');
    } finally { await api.close(); }
  });

  test('GitLab collection respects the current source scope even for cached unassigned issues', async ({ appPage: page }) => {
    const api = await fakeGitLab();
    try {
      const id = await page.locator('.project-group').first().getAttribute('data-project-id');
      api.issues = [api.issue(1, 'Portal: Removed source'), api.issue(1, 'Portal: Selected source', { project_id: 102 })];
      await connectGitLab(page, api); await syncGitLab();
      await page.getByLabel('GitLab project IDs').fill('102');
      await page.getByRole('button', { name: 'Save GitLab connection', exact: true }).click();
      await bindGitLab(page, id, 'Portal'); await syncGitLab(); await page.reload();
      await expect(gitlabRows(page)).toHaveCount(1);
      await expect(gitlabRows(page)).toContainText('Selected source');
    } finally { await api.close(); }
  });

  test('GitLab transient failures back off durably and never follow credential-bearing redirects', async ({ appPage: page }) => {
    const api = await fakeGitLab();
    const other = await fakeGitLab();
    try {
      await connectGitLab(page, api);
      api.status = 503;
      const delay = () => gitlabDB(`
from django.utils import timezone
connection = GitLabConnection.objects.get()
print(json.dumps((connection.next_run - timezone.now()).total_seconds()))
`);
      await syncGitLab(); const first = await delay();
      await syncGitLab(); const second = await delay();
      expect(second).toBeGreaterThan(first * 1.8);
      api.status = 429; api.retryAfter = '600';
      await syncGitLab(); expect(await delay()).toBeGreaterThan(590);
      api.status = 302; api.redirectTo = other.url; api.retryAfter = '';
      await syncGitLab();
      expect(other.requests).toHaveLength(0);
      await page.reload();
      await expect(page.locator('#gitlab-sync-status')).toContainText('request-failed');
    } finally { await api.close(); await other.close(); }
  });

  test('GitLab groups discover projects and source unavailability does not erase assignments', async ({ appPage: page }) => {
    const api = await fakeGitLab();
    try {
      const projectId = await page.locator('.project-group').first().getAttribute('data-project-id');
      api.groups[9] = [101, 103];
      api.issues = [api.issue(1, 'Portal: Group issue', { project_id: 103 })];
      await connectGitLab(page, api);
      await page.getByLabel('GitLab project IDs').fill('');
      await page.getByLabel('GitLab group IDs').fill('9');
      await page.getByRole('button', { name: 'Save GitLab connection', exact: true }).click();
      await bindGitLab(page, projectId, 'Portal'); await syncGitLab(); await page.reload();
      await expect(gitlabRows(page)).toHaveCount(1);
      api.omitFromList = true;
      api.failures['/api/v4/projects/103/issues/1'] = 404;
      await syncGitLab(); await page.reload();
      await expect(gitlabRows(page)).toHaveCount(1);
      await expect(gitlabRows(page)).toContainText('Source unavailable');
      delete api.failures['/api/v4/projects/103/issues/1'];
      api.issues[0].state = 'closed';
      await syncGitLab(); await page.reload();
      await expect(gitlabRows(page)).toHaveAttribute('data-state', 'done');
      await expect(gitlabRows(page)).not.toContainText('Source unavailable');
    } finally { await api.close(); }
  });

  test('GitLab stale sync cannot claim issues after the collector changes and leases prevent duplicate polling', async ({ appPage: page }) => {
    const api = await fakeGitLab();
    let release;
    let firstSync;
    try {
      const ids = await page.locator('.project-group').evaluateAll(groups => groups.map(g => Number(g.dataset.projectId)));
      api.issues = [api.issue(1, 'Portal: Race')];
      await connectGitLab(page, api); await bindGitLab(page, ids[0], 'Portal');
      let reached;
      const started = new Promise(resolve => { reached = resolve; });
      const wait = new Promise(resolve => { release = resolve; });
      api.beforeRequest = async url => {
        if (url.pathname.endsWith('/resource_state_events')) { reached(); await wait; }
      };
      firstSync = syncGitLab();
      await started;
      const count = api.requests.length;
      await syncGitLab();
      expect(api.requests.length).toBe(count);
      expect(await postForm(page, `/projects/${ids[0]}/set-completed/`, {})).toBe(200);
      await bindGitLab(page, ids[1], 'Portal');
      release(); await firstSync;
      await page.goto(`/projects/${ids[0]}/?tab=gitlab`); await expect(gitlabRows(page)).toHaveCount(0);
      await syncGitLab(); await page.goto(`/projects/${ids[1]}/?tab=gitlab`); await expect(gitlabRows(page)).toHaveCount(1);
    } finally { if (release) release(); if (firstSync) await firstSync; await api.close(); }
  });

  test('GitLab sync retries SQLite result writes without repeating API requests', async ({ appPage: page }) => {
    const api = await fakeGitLab();
    let release;
    let syncing;
    try {
      const id = await page.locator('.project-group').first().getAttribute('data-project-id');
      api.issues = [api.issue(1, 'Portal: Locked write')];
      await connectGitLab(page, api); await bindGitLab(page, id, 'Portal');
      let reached;
      const started = new Promise(resolve => { reached = resolve; });
      const wait = new Promise(resolve => { release = resolve; });
      api.beforeRequest = async url => {
        if (url.pathname.endsWith('/resource_state_events')) { reached(); await wait; }
      };
      syncing = syncGitLab(); await started;
      const count = api.requests.length;
      const lock = await holdSQLiteWriteLock();
      release(); await lock.done; await syncing;
      expect(api.requests.length).toBe(count);
      await page.reload(); await expect(gitlabRows(page)).toHaveCount(1);
    } finally { if (release) release(); if (syncing) await syncing; await api.close(); }
  });

  test('GitLab project workspace moves retire private source associations', async ({ appPage: page }) => {
    const api = await fakeGitLab();
    try {
      const ids = await page.locator('.project-group').evaluateAll(groups => groups.map(g => Number(g.dataset.projectId)));
      api.issues = [api.issue(1, 'Portal: Original workspace only')];
      await connectGitLab(page, api); await bindGitLab(page, ids[0], 'Portal'); await syncGitLab();
      const target = await gitlabDB(`
from django.contrib.auth.models import User
target = Membership.objects.get(user__username='pm2').workspace
Membership.objects.get_or_create(workspace=target, user=User.objects.get(username='demo'), defaults={'role': 'pm'})
print(json.dumps(target.pk))
`);
      await page.goto('/'); await page.locator(`#proj-${ids[0]} .name`).click();
      await expect(page.locator('#project-popover')).toContainText('Private issue data will not move');
      expect(await postForm(page, `/projects/${ids[0]}/move-workspace/`, { workspace_id: String(target) })).toBe(200);
      await bindGitLab(page, ids[1], 'Portal'); await syncGitLab(); await page.reload();
      await expect(gitlabRows(page)).toHaveCount(0);
      expect(await postForm(page, `/workspaces/${target}/switch/`, {})).toBe(200);
      await page.goto(`/projects/${ids[0]}/?tab=gitlab`);
      await expect(page.locator('#gitlab-project')).toHaveCount(0);
      expect(await page.content()).not.toContain('Original workspace only');
    } finally { await api.close(); }
  });

  test('GitLab input validation rejects unsafe origins without reflecting tokens', async ({ appPage: page }) => {
    await page.goto('/workspaces/gitlab/');
    for (const url of ['http://example.com', 'https://user:password@example.com', 'https://example.com/path', 'https://[invalid']) {
      const status = await postForm(page, '/workspaces/gitlab/', { action: 'connect', instance_url: url, token: 'never-reflect-this', project_ids: '101' });
      expect(status).toBe(200);
      await expect(page.locator('#gitlab-connection-status')).toContainText('Disconnected');
    }
    const response = await page.request.post('/workspaces/gitlab/', { form: { action: 'connect', instance_url: 'http://example.com', token: 'never-reflect-this', project_ids: '101', csrfmiddlewaretoken: await page.locator('[name=csrfmiddlewaretoken]').first().inputValue() }, headers: { Referer: page.url() } });
    expect(await response.text()).not.toContain('never-reflect-this');
  });

  test('GitLab deletion retires ownership and private metadata stays workspace scoped', async ({ appPage: page }) => {
    const api = await fakeGitLab();
    try {
      const ids = await page.locator('.project-group').evaluateAll(groups => groups.map(g => Number(g.dataset.projectId)));
      api.issues = [api.issue(1, 'Portal: Private issue')];
      await connectGitLab(page, api); await bindGitLab(page, ids[0], 'Portal'); await syncGitLab();
      await page.reload();
      const roadmap = await enableRoadmap(page);
      const publicResponse = await page.request.get(roadmap);
      expect(publicResponse.status()).toBe(200);
      expect(await publicResponse.text()).not.toContain('Private issue');
      expect(await publicResponse.text()).not.toContain(api.url);
      await postForm(page, `/projects/${ids[0]}/delete/`, {});
      await bindGitLab(page, ids[1], 'Portal'); await syncGitLab(); await page.reload();
      await expect(gitlabRows(page)).toHaveCount(0);
      expect(await gitlabDB(`
retired = GitLabIssue.objects.get(retired=True)
print(json.dumps(not retired.title and not retired.intervals and not retired.events.exists()))
`)).toBe(true);
      await signInAs(page, 'member1');
      expect((await page.request.get('/workspaces/gitlab/')).status()).toBe(403);
      expect(await postForm(page, `/projects/${ids[1]}/gitlab/`, { prefix: 'Other', collect: 'on', fallback: 'unclassified' })).toBe(403);
      await signInAs(page, 'pm2');
      expect((await page.request.get(`/projects/${ids[1]}/`)).status()).toBe(404);
      await page.goto('/workspaces/gitlab/');
      expect(await page.content()).not.toContain('Private issue');
      await expect(page.locator('#gitlab-connection-status')).toContainText('Disconnected');
    } finally { await api.close(); }
  });
});

test.describe('e2e setup', () => {
  test('worker databases and subprocesses are isolated from other Django servers', async ({ appPage: page, browser }) => {
    const { stdout } = await promisify(execFile)('uv', ['run', 'python', 'src/manage.py', 'shell', '-c', `
import json
from django.conf import settings
from pathlib import Path
print(json.dumps({'database': str(Path(settings.DATABASES['default']['NAME']).resolve())}))
`], {
      cwd: path.resolve(__dirname, '../..'),
      env: djangoEnv({ DJANGO_SETTINGS_MODULE: 'config.settings' }),
    });
    const database = JSON.parse(stdout.trim().split('\n').at(-1)).database;
    expect(path.resolve(database)).not.toBe(path.resolve(__dirname, '../../db.e2e.sqlite3'));
    expect(database.startsWith(tmpdir() + path.sep)).toBe(true);
    const { startWorkerServer } = require('../server');
    const otherServer = await startWorkerServer();
    const otherContext = await browser.newContext({ baseURL: otherServer.url });
    try {
      expect(otherServer.env.DJANGO_DB_PATH).not.toBe(database);
      expect(new URL(otherServer.url).port).not.toBe(new URL(page.url()).port);
      const other = await otherContext.newPage();
      await login(other);
      await page.goto('/profile/');
      await page.getByLabel('First name', { exact: true }).fill('Primary worker');
      await page.getByRole('button', { name: 'Save profile', exact: true }).click();
      await reset(other.request);
      await page.reload();
      await expect(page.getByLabel('First name', { exact: true })).toHaveValue('Primary worker');
      await login(other);
      await other.goto('/profile/');
      await other.getByLabel('First name', { exact: true }).fill('Other worker');
      await other.getByRole('button', { name: 'Save profile', exact: true }).click();
      await reset(page.request);
      await other.reload();
      await expect(other.getByLabel('First name', { exact: true })).toHaveValue('Other worker');
    } finally {
      await otherContext.close();
      await otherServer.stop();
    }
  });

  test('e2e seed uses fast password hashing while normal settings remain secure', async ({ appPage: page }) => {
    const { stdout } = await promisify(execFile)('uv', ['run', 'python', 'src/manage.py', 'shell', '-c', `
import json
from django.conf import settings
from django.contrib.auth import get_user_model
print(json.dumps({'default_hasher': settings.PASSWORD_HASHERS[0], 'seed_algorithm': get_user_model().objects.get(username='demo').password.split('$', 1)[0]}))
`], {
      cwd: path.resolve(__dirname, '../..'),
      env: djangoEnv({ DJANGO_SETTINGS_MODULE: 'config.settings' }),
    });
    const result = JSON.parse(stdout.trim().split('\n').at(-1));
    expect(result.default_hasher).toBe('django.contrib.auth.hashers.PBKDF2PasswordHasher');
    expect(result.seed_algorithm).toBe('md5');
    await expect(page.locator('.sidebar-user .user-name')).toHaveText('demo');
  });

  test('fast e2e settings refuse normal databases and missing safety opt-ins', async () => {
    const safe = {
      ...process.env,
      PYTHONPATH: 'src',
      DJANGO_SECRET_KEY: 'settings-safety-test-only',
      DJANGO_DEBUG: 'true',
      DJANGO_ENABLE_TEST_RESET: 'true',
      DJANGO_ALLOW_INSECURE_SEED: 'true',
      DJANGO_DB_PATH: 'db.e2e.sqlite3',
    };
    for (const override of [
      { DJANGO_DEBUG: 'false' },
      { DJANGO_ENABLE_TEST_RESET: 'false' },
      { DJANGO_ALLOW_INSECURE_SEED: 'false' },
      { DJANGO_DB_PATH: 'db.sqlite3' },
      { DJANGO_DB_PATH: '' },
    ]) {
      await expect(promisify(execFile)('uv', ['run', 'python', '-c', 'import config.settings_e2e'], {
        cwd: path.resolve(__dirname, '../..'), env: { ...safe, ...override },
      })).rejects.toMatchObject({ stderr: expect.stringContaining('config.settings_e2e requires') });
    }
  });

  test('routine fixture login still requires a valid password and CSRF token', async ({ page, request }) => {
    await reset(request);
    const form = await page.request.get('/accounts/login/');
    const csrf = (await form.text()).match(/name="csrfmiddlewaretoken"[^>]*value="([^"]+)"/)[1];
    const missingToken = await page.request.post('/accounts/login/', {
      form: { username: 'demo', password: 'demo' }, maxRedirects: 0,
    });
    expect(missingToken.status()).toBe(403);
    const wrongPassword = await page.request.post('/accounts/login/', {
      form: { username: 'demo', password: 'wrong', csrfmiddlewaretoken: csrf },
      headers: { Referer: form.url() }, maxRedirects: 0,
    });
    expect(wrongPassword.status()).toBe(200);
    expect((await page.request.get('/', { maxRedirects: 0 })).status()).toBe(302);
    await login(page);
    await expect(page.locator('.sidebar-user .user-name')).toHaveText('demo');
  });

  test('routine fixture login uses the real session without navigating through the login form', async ({ page, request }) => {
    await reset(request);
    const navigations = [];
    page.on('request', request => {
      if (request.isNavigationRequest() && request.frame() === page.mainFrame()) {
        navigations.push(new URL(request.url()).pathname);
      }
    });
    await login(page);
    await expect(page.locator('#grid-scroll')).toBeVisible();
    await expect(page.locator('.sidebar-user .user-name')).toHaveText('demo');
    expect(navigations).toEqual(['/']);
    expect((await page.context().cookies()).find(cookie => cookie.name === 'nano_pm_sessionid')?.httpOnly).toBe(true);
    await page.reload();
    await expect(page.locator('.sidebar-user .user-name')).toHaveText('demo');
  });
});

test.describe('workload estimates', () => {
  test('workload save confirmation is a dismissible German toast, not inline text', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'member1');
    await page.goto('/profile/workload/');
    await page.locator('.lang-switch button[value="de"]').click();
    const inputs = page.locator('[data-workload-percentage]');
    await inputs.nth(0).fill('30');
    await inputs.nth(1).fill('60');
    await inputs.nth(2).fill('10');
    await page.getByRole('button', { name: 'Schätzung speichern', exact: true }).click();
    const toast = page.locator('#toast-slot .nano-toast');
    await expect(toast).toContainText('Schätzung gespeichert.');
    await expect(page.locator('#workload-content')).not.toContainText('Schätzung gespeichert.');
    await toast.getByRole('button').click();
    await expect(toast).toHaveCount(0);
    await inputs.nth(0).fill('20');
    await page.locator('#workload-form').evaluate(form => form.requestSubmit());
    await expect(page.locator('#workload-content [role=alert]')).toBeVisible();
    await expect(toast).toHaveCount(0);
  });
  test('workload check-in opens empty with adjacent previous values and saves a fresh estimate', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'member1');
    await submitWorkloadExample(page);
    await ageWorkloadCheckin();
    await page.goto('/');
    const dialog = page.getByRole('dialog', { name: 'How is your work split right now?' });
    await expect(dialog).toBeVisible();
    await expect(dialog.getByText('Use previous 30%', { exact: true })).toBeVisible();
    await expect(dialog.getByText('Use previous 40%', { exact: true })).toBeVisible();
    await expect(dialog.getByLabel('Maintenance percentage', { exact: true })).toHaveValue('');
    await expect(dialog.getByLabel('Project work: API Migration percentage', { exact: true })).toHaveValue('');
    await expect(dialog.locator('[data-workload-center-value]')).toHaveText('0%');
    await expect(dialog.locator('[data-workload-slice]:visible')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Still accurate' })).toHaveCount(0);
    const submit = dialog.getByRole('button', { name: 'Submit estimate', exact: true });
    await expect(submit).toBeDisabled();
    await dialog.getByLabel('Maintenance percentage', { exact: true }).fill('20');
    await dialog.getByLabel('Project work percentage', { exact: true }).fill('80');
    await expect(submit).toBeDisabled(); // Empty is not an explicit zero.
    await dialog.getByLabel('Meetings percentage', { exact: true }).fill('0');
    await dialog.getByLabel('Project work: API Migration percentage', { exact: true }).fill('50');
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect(dialog).not.toBeVisible();
    await expect(page.locator('#toast-slot .nano-toast')).toContainText('Estimate saved.');
    await page.reload();
    await expect(page.locator('#workload-checkin-dialog')).toHaveCount(0);
    await page.goto('/profile/workload/');
    await expect(page.getByLabel('Maintenance percentage', { exact: true })).toHaveValue('20');
    await expect(page.getByLabel('Project work: API Migration percentage', { exact: true })).toHaveValue('50');
    await expect(page.locator('[data-workload-history]')).toHaveCount(2);
  });

  test('workload check-in previous-value buttons fill only their own input without submitting', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'member1');
    await submitWorkloadExample(page, { maintenance: 40, meetings: 0 });
    await expect(page.locator('[data-workload-history]')).toHaveCount(1);
    await ageWorkloadCheckin();
    await page.goto('/');
    const dialog = page.locator('#workload-checkin-dialog');
    await expect(dialog).toBeVisible();
    for (const language of ['en', 'de']) {
      if (language === 'de') {
        await postForm(page, '/i18n/setlang/', { language, next: '/' });
        await page.reload();
        await expect(dialog.getByText('Vorherige 60 % übernehmen', { exact: true })).toBeVisible();
      }
      for (const width of [1024, 375, 320]) {
        await page.setViewportSize({ width, height: 900 });
        const positions = await dialog.locator('[data-workload-previous-for]').evaluateAll(buttons => buttons.map(button => {
          const input = document.getElementById(button.dataset.workloadPreviousFor);
          const b = button.getBoundingClientRect(), i = input.getBoundingClientRect();
          return {
            beside: b.left >= i.right && Math.min(b.bottom, i.bottom) > Math.max(b.top, i.top),
            sameGroup: button.parentElement === input.parentElement,
          };
        }));
        expect(positions.every(position => position.beside && position.sameGroup)).toBe(true);
        expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
      }
    }
    await postForm(page, '/i18n/setlang/', { language: 'en', next: '/' });
    await page.reload();
    await expect(dialog).toBeVisible();
    let submissions = 0;
    page.on('request', request => {
      if (request.url().endsWith('/profile/workload/save/') && request.method() === 'POST') submissions++;
    });
    const maintenance = dialog.getByLabel('Maintenance percentage', { exact: true });
    const projects = dialog.getByLabel('Project work percentage', { exact: true });
    const meetings = dialog.getByLabel('Meetings percentage', { exact: true });
    const allocation = dialog.getByLabel('Project work: API Migration percentage', { exact: true });
    const submit = dialog.getByRole('button', { name: 'Submit estimate', exact: true });
    await dialog.getByRole('button', { name: 'Use previous estimate for Maintenance: 40%', exact: true }).click();
    await expect(maintenance).toHaveValue('40');
    await expect(maintenance).toBeFocused();
    await expect(projects).toHaveValue('');
    await expect(meetings).toHaveValue('');
    await expect(allocation).toHaveValue('');
    await expect(dialog.locator('[data-workload-center-value]')).toHaveText('40%');
    await dialog.getByRole('button', { name: 'Use previous estimate for Project work: 60%', exact: true }).click();
    const zero = dialog.getByRole('button', { name: 'Use previous estimate for Meetings: 0%', exact: true });
    await zero.focus();
    await page.keyboard.press('Space');
    await expect(meetings).toHaveValue('0');
    await expect(submit).toBeDisabled(); // The project input is still empty.
    await page.setViewportSize({ width: 375, height: 812 });
    const previousProject = dialog.getByRole('button', { name: 'Use previous estimate for Project work / API Migration: 40%', exact: true });
    await previousProject.focus();
    await page.keyboard.press('Enter');
    await expect(allocation).toHaveValue('40');
    await expect(allocation).toBeFocused();
    await expect(projects).toHaveValue('60');
    await expect(dialog.locator('[data-workload-project-slice]:visible')).toHaveAttribute('data-percentage', '40');
    await expect(submit).toBeEnabled();
    expect(submissions).toBe(0);
    await submit.click();
    await expect(dialog).not.toBeVisible();
    await expect(page.locator('#toast-slot')).toContainText('Estimate saved.');
    expect(submissions).toBe(1);
  });

  test('workload check-in allows dismissal, manual reopening and a persistent one-week snooze', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'member1', { keepCheckin: true });
    await page.goto('/');
    const dialog = page.locator('#workload-checkin-dialog');
    await expect(dialog).toBeVisible();
    await expect(dialog.locator('[data-workload-previous]')).toHaveCount(0);
    await page.keyboard.press('Escape');
    await expect(dialog).not.toBeVisible();
    await page.goto('/activity/');
    await expect(dialog).not.toBeVisible();
    await page.getByRole('button', { name: 'Workload check-in due', exact: true }).click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Remind me next week', exact: true }).click();
    await expect(page.locator('#toast-slot .nano-toast')).toContainText('We’ll remind you next week.');
    await page.evaluate(() => sessionStorage.clear());
    await page.reload();
    await expect(dialog).toHaveCount(0);
    await ageWorkloadCheckin(31, 8);
    await page.reload();
    await expect(dialog).toBeVisible();
    await page.keyboard.press('Escape');
    await page.goto('/profile/workload/');
    await expect(page.locator('[data-workload-history]')).toHaveCount(0);
  });

  test('workload check-in rejects blank categories and is unavailable to exempt members', async ({ appPage: page }) => {
    expect(await postForm(page, '/profile/workload/check-in/snooze/', {})).toBe(403);
    await enableWorkload(page);
    await signInAs(page, 'member1', { keepCheckin: true });
    await page.goto('/');
    await expect(page.locator('#workload-checkin-dialog')).toBeVisible();
    const fields = await page.locator('#workload-form').evaluate(form => Object.fromEntries(new FormData(form)));
    const category = Object.keys(fields).find(key => key.startsWith('category_'));
    fields[category] = '100';
    // Bypass browser validity: omitted/empty fields must not become implicit zeros.
    await page.locator('#workload-form').evaluate((form, fields) => {
      for (const [name, value] of Object.entries(fields)) {
        const input = form.elements.namedItem(name);
        if (input) input.value = value;
      }
      form.noValidate = true;
      form.requestSubmit();
    }, fields);
    await expect(page.locator('#workload-content [role=alert]')).toContainText('Enter a percentage for every category.');
    await expect(page.locator('#workload-checkin-dialog')).toBeVisible();
    await expect(page.getByLabel('Meetings percentage', { exact: true })).toHaveValue('');
    await page.keyboard.press('Escape');
    await page.goto('/profile/workload/');
    await expect(page.locator('[data-workload-history]')).toHaveCount(0);
  });
  test('workload overview uses the shared average donut and per-user history bars', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'member1');
    await submitWorkloadExample(page);
    await page.getByLabel('Maintenance percentage', { exact: true }).fill('31');
    await page.getByLabel('Project work percentage', { exact: true }).fill('59');
    await page.getByRole('button', { name: 'Save estimate', exact: true }).click();
    await expect(page.locator('#workload-status')).toContainText('Estimate saved');
    await signInAs(page, 'ideaeditor');
    await submitWorkloadExample(page);
    await page.getByLabel('Project work percentage', { exact: true }).fill('61');
    await page.getByLabel('Meetings percentage', { exact: true }).fill('9');
    await page.getByLabel('Project work: API Migration percentage', { exact: true }).fill('10');
    await page.getByRole('button', { name: 'Save estimate', exact: true }).click();
    await expect(page.locator('#workload-status')).toContainText('Estimate saved');
    await signInAs(page, 'demo');
    await page.goto('/workload/overview/');
    await expect(page.locator('#workload-coverage')).toHaveText('2 of 3 participating members reported.');
    const average = page.locator('#workload-averages');
    await expect(average.locator('[data-workload-donut]')).toBeVisible();
    await expect(average.locator('[data-workload-center-value]')).toHaveText('100%');
    await expect(average.locator('[data-workload-slice][data-percentage="30.5"]')).toHaveAttribute('stroke-dasharray', '29.7 70.3');
    await expect(average.locator('[data-workload-project-slice]')).toHaveAttribute('data-percentage', '25');
    await expect(average.locator('[data-workload-project-slice]')).toHaveAttribute('stroke-dashoffset', '-30.7');
    await expect(average).toContainText('API Migration: 25%');
    await expect(average).toContainText('Unspecified project work: 35%');
    const member = page.locator('[data-workload-user="member1"]');
    await expect(member.locator('[data-workload-donut]')).toHaveCount(0);
    await expect(member.locator('table tbody tr')).toHaveCount(1);
    await expect(member.locator('td').first().locator('time')).toBeVisible();
    await expect(member.locator('td').nth(1).getByRole('img', { name: 'Workload allocation', exact: true })).toBeVisible();
    await expect(member.locator('span[title="Maintenance: 31%"]')).toBeVisible();
    await expect(member.locator('span[title^="Project work:"]')).toHaveAttribute('title', 'Project work: 59%\nAPI Migration: 40%\nUnspecified project work: 19%');
    await expect(member).not.toContainText('API Migration:');
    await expect(page.locator('main input[type="range"], main input[type="number"]')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Save estimate', exact: true })).toHaveCount(0);
    await page.getByRole('button', { name: 'DE', exact: true }).click();
    await expect(average.locator('[data-workload-slice][data-percentage="30.5"]')).toHaveAttribute('stroke-dasharray', '29.7 70.3');
    await page.setViewportSize({ width: 320, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.getByLabel('Person', { exact: true }).selectOption({ label: 'member1' });
    await page.getByRole('button', { name: 'Filtern', exact: true }).click();
    await expect(average.locator('[data-workload-slice][data-percentage="31"]')).toBeVisible();
    await expect(average.locator('[data-workload-project-slice]')).toHaveAttribute('data-percentage', '40');
  });

  test('workload dashboard carries monthly snapshots forward without weighting frequent reporters', async ({ appPage: page }) => {
    await enableWorkload(page);
    const fixture = await seedWorkloadDashboard();
    await page.goto('/workload/overview/');
    const months = page.locator('#workload-timeline [data-workload-month]');
    await expect(months).toHaveCount(12);
    const dates = await months.evaluateAll(rows => rows.map(row => row.dataset.workloadMonth));
    expect(dates).toEqual([...dates].sort().reverse());
    const month = offset => months.nth(-offset);
    await expect(month(-6)).toHaveAttribute('data-reported', '0');
    await expect(month(-6).locator('[data-category-key]')).toHaveCount(0);
    await expect(month(-5)).toHaveAttribute('data-reported', '1');
    await expect(month(-5).locator('[data-category-key]').first()).toHaveAttribute('data-percentage', '40');
    await expect(month(-4)).toHaveAttribute('data-reported', '2');
    await expect(month(-4).locator('[data-category-key]').first()).toHaveAttribute('data-percentage', '60');
    // No new reports: carry the same mix forward, rather than interpolate.
    await expect(month(-3).locator('[data-category-key]').first()).toHaveAttribute('data-percentage', '60');
    await expect(month(-2).locator('[data-category-key]').first()).toHaveAttribute('data-percentage', '70');
    await expect(month(0).locator('[data-category-key]').first()).toHaveAttribute('data-percentage', '40');
    await expect(month(0)).toHaveAttribute('data-participating', '3');
    await expect(month(-1)).toHaveAttribute('data-outdated', '1');
    await month(-4).locator('summary').click();
    await expect(month(-4).getByRole('cell', { name: '60%', exact: true })).toBeVisible();
    const highlight = page.locator('#workload-timeline').getByRole('button', { name: 'Maintenance', exact: true });
    await highlight.click();
    await expect(highlight).toHaveAttribute('aria-pressed', 'true');
    await expect(month(0).locator('[data-category-key]').nth(1)).toHaveClass(/is-muted/);
    await highlight.click();
    await expect(highlight).toHaveAttribute('aria-pressed', 'false');
    await expect(month(0).locator('[data-category-key]').nth(1)).not.toHaveClass(/is-muted/);
    // Team and person filters must affect every visualization, not only the donut.
    await page.getByLabel('Team', { exact: true }).selectOption(fixture.team);
    await page.getByRole('button', { name: 'Filter', exact: true }).click();
    await expect(month(0)).toHaveAttribute('data-reported', '1');
    await expect(month(0).locator('[data-category-key]').first()).toHaveAttribute('data-percentage', '60');
    await page.getByLabel('Person', { exact: true }).selectOption(fixture.ideaeditor);
    await page.getByRole('button', { name: 'Filter', exact: true }).click();
    await expect(month(0)).toHaveAttribute('data-reported', '0');
    await expect(page.locator('#workload-heatmap tbody tr[data-person]')).toHaveCount(0);
    await expect(page.locator('#workload-heatmap')).toContainText('No people match these filters.');
    await page.getByLabel('Team', { exact: true }).selectOption('');
    await page.getByRole('button', { name: 'Filter', exact: true }).click();
    await expect(month(0)).toHaveAttribute('data-reported', '1');
    await expect(month(0).locator('[data-category-key]').first()).toHaveAttribute('data-percentage', '20');
    await expect(page.locator('#workload-heatmap tbody tr')).toHaveCount(1);
    await page.reload();
    await expect(page.getByLabel('Person', { exact: true })).toHaveValue(fixture.ideaeditor);
    await expect(month(0).locator('[data-category-key]').first()).toHaveAttribute('data-percentage', '20');
  });

  test('workload dashboard heatmap distinguishes missing estimates, sorts and opens personal history', async ({ appPage: page }) => {
    await enableWorkload(page);
    await seedWorkloadDashboard();
    await page.goto('/workload/overview/');
    const heatmap = page.locator('#workload-heatmap');
    await expect(heatmap.getByRole('columnheader', { name: 'Maintenance', exact: true })).toBeVisible();
    const member = heatmap.locator('[data-person="member1"]');
    await expect(member.locator('[data-percentage]').first()).toHaveAttribute('data-percentage', '60');
    await expect(member.getByRole('time')).toHaveCount(1);
    await expect(heatmap.locator('[data-person="multi1"]')).toContainText('Not reported');
    await expect(heatmap.locator('[data-person="multi1"] [data-percentage]')).toHaveCount(0);
    await expect(heatmap.locator('[data-person="demo"]')).toContainText('Exempt');
    await expect(heatmap.locator('[data-person="ideaeditor"] [data-percentage]').last()).toHaveAttribute('data-percentage', '0');
    await heatmap.getByRole('link', { name: 'Maintenance', exact: true }).click();
    await expect(heatmap.locator('tbody tr').first()).toHaveAttribute('data-person', 'member1');
    await expect(heatmap.getByRole('columnheader', { name: 'Maintenance', exact: true })).toHaveAttribute('aria-sort', 'descending');
    await member.getByRole('link', { name: 'member1', exact: true }).click();
    await expect(page.getByLabel('Person', { exact: true })).not.toHaveValue('');
    await expect(heatmap.locator('tbody tr')).toHaveCount(1);
    await expect(page.locator('#workload-person-history')).toBeVisible();
    await expect(page.locator('#workload-person-history [data-workload-history]')).toHaveCount(20);
    await page.setViewportSize({ width: 320, height: 900 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.getByRole('button', { name: 'DE', exact: true }).click();
    await page.locator('#workload-timeline-heading').scrollIntoViewIfNeeded();
    await expect(page.getByRole('heading', { name: 'Arbeitsverteilung im Zeitverlauf', exact: true })).toBeVisible();
    await expect(page.locator('#workload-timeline [data-workload-month]').first().locator('[data-category-key]').first()).toHaveAttribute('data-percentage', '60');
  });

  test('workload dashboard retains pre-window estimates and deleted categories without leaking other workspaces', async ({ appPage: page }) => {
    await enableWorkload(page);
    const { stdout } = await promisify(execFile)('uv', ['run', 'python', 'src/manage.py', 'shell', '-c', `
from datetime import timedelta
from django.utils import timezone
from data.models import Membership, WorkloadReport, WorkloadAllocation, WorkloadCategory
membership = Membership.objects.get(user__username='member1')
workspace = membership.workspace
category = WorkloadCategory.objects.create(workspace=workspace, name='Retired category')
report = WorkloadReport.objects.create(workspace=workspace, user=membership.user, user_label='member1')
WorkloadReport.objects.filter(pk=report.pk).update(reviewed_at=timezone.now()-timedelta(days=800))
WorkloadAllocation.objects.create(report=report, category=category, category_label=category.name, percentage=100)
category.delete()
foreign = Membership.objects.get(user__username='pm2').workspace
foreign_report = WorkloadReport.objects.create(workspace=foreign, user=membership.user, user_label='member1')
WorkloadAllocation.objects.create(report=foreign_report, category_label='Secret category', percentage=100)
print(membership.user_id)
`], { cwd: path.resolve(__dirname, '../..'), env: djangoEnv() });
    await page.goto('/workload/overview/');
    const months = page.locator('#workload-timeline [data-workload-month]');
    await expect(months.last()).toHaveAttribute('data-reported', '1');
    await expect(months.last()).toHaveAttribute('data-outdated', '1');
    await expect(months.last().locator('[data-category-key]')).toHaveAttribute('data-percentage', '100');
    await expect(page.locator('#workload-timeline')).toContainText('Retired category');
    await expect(page.locator('main')).not.toContainText('Secret category');
    const member = page.locator('#workload-heatmap [data-person="member1"]');
    await expect(member.locator('[data-percentage]')).toHaveCount(1);
    await expect(member.locator('[data-percentage]')).toHaveAttribute('data-percentage', '100');
    await expect(member.getByLabel('Not recorded', { exact: true })).toHaveCount(3);
    await page.getByLabel('Person', { exact: true }).selectOption(stdout.trim().split('\n').at(-1));
    await page.getByRole('button', { name: 'Filter', exact: true }).click();
    await expect(page.locator('#workload-person-history [data-workload-history]')).toHaveCount(1);
    await signInAs(page, 'member1');
    expect((await page.goto('/workload/overview/')).status()).toBe(403);
  });

  test('workload overview keeps small averaged project shares visible in the shared donut', async ({ appPage: page }) => {
    await enableWorkload(page);
    for (const username of ['member1', 'ideaeditor', 'multi1']) {
      await signInAs(page, username);
      await page.goto('/profile/workload/');
      await page.getByLabel('Project work percentage', { exact: true }).fill('100');
      if (username === 'member1') {
        await page.getByText('Optional project breakdown', { exact: true }).click();
        await page.locator('.workload-projects').getByRole('button', { name: 'Add API Migration', exact: true }).click();
        await page.getByLabel('Project work: API Migration percentage', { exact: true }).fill('1');
      }
      await page.getByRole('button', { name: 'Save estimate', exact: true }).click();
      await expect(page.locator('#workload-status')).toContainText('Estimate saved');
    }
    await signInAs(page, 'demo');
    await page.goto('/workload/overview/');
    const project = page.locator('#workload-averages [data-workload-project-slice]');
    await expect(project).toHaveAttribute('data-percentage', '0.333333');
    expect(Number((await project.getAttribute('stroke-dasharray')).split(' ')[0])).toBeGreaterThan(0);
    await expect(page.locator('#workload-averages [data-workload-center-value]')).toHaveText('100%');
  });

  test('workload overview shared donut represents an empty respondent set without invented allocations', async ({ appPage: page }) => {
    await enableWorkload(page);
    await page.goto('/workload/overview/');
    const average = page.locator('#workload-averages');
    await expect(average.locator('[data-workload-donut]')).toBeVisible();
    await expect(average.locator('[data-workload-center-value]')).toHaveText('0%');
    await expect(average.locator('[data-workload-remainder]')).toHaveAttribute('data-percentage', '100');
    await expect(average).toContainText('No reports from participating members.');
    await expect(page.locator('[data-workload-user="member1"]')).toContainText('Not reported');
    await expect(page.locator('[data-workload-user="demo"]')).toContainText('Exempt');
    await expect(page.locator('[data-workload-project-slice]')).toHaveCount(0);
  });

  test('German workload guidance and validation use informal address', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'member1');
    await page.goto('/profile/workload/');
    await page.getByRole('button', { name: 'DE', exact: true }).click();
    await expect(page.locator('#workload-content')).toContainText('Anteile deiner Arbeit, keine Stunden.');
    await expect(page.getByRole('heading', { name: 'Deine aktiven Projekte', exact: true })).toBeVisible();
    await page.getByText('Optionale Aufteilung nach Projekten', { exact: true }).click();
    await expect(page.locator('.workload-project-body')).toContainText('Anteile deiner gesamten Arbeit in Prozent');
    await expect(page.getByLabel('Alle Projekte anzeigen', { exact: true })).not.toBeChecked();
    await expect(page.locator('.workload-project-body')).toContainText('Lass den Rest ohne Zuordnung oder wähle unten ein Projekt.');
    await expect(page.locator('body')).not.toContainText(/\b(?:Sie|Ihnen|Ihr(?:e|en|em|er|es)?)\b/);

    const maintenance = page.getByLabel('Maintenance – Prozentanteil', { exact: true });
    await maintenance.fill('-1');
    await expect(page.locator('#workload-feedback')).toHaveText('Gib ganze Prozentwerte zwischen 0 und 100 ein.');
    await maintenance.fill('100');
    await page.getByLabel('Meetings – Prozentanteil', { exact: true }).fill('10');
    await expect(page.locator('#workload-feedback')).toHaveText('10% zu viel — reduziere einen Anteil');
    await expect(page.getByRole('button', { name: 'Schätzung speichern', exact: true })).toBeDisabled();
  });

  for (const width of [320, 520, 1024]) {
    test(`workload percentage inputs remain readable at ${width}px`, async ({ appPage: page }, testInfo) => {
      await enableWorkload(page);
      await signInAs(page, 'member1');
      await page.goto('/profile/workload/');
      await page.getByRole('button', { name: 'DE', exact: true }).click();
      await expect(page.getByLabel('Maintenance – Prozentanteil', { exact: true })).toBeVisible();
      await page.setViewportSize({ width, height: 900 });
      await page.getByLabel('Project work – Prozentanteil', { exact: true }).fill('57');
      await page.getByText('Optionale Aufteilung nach Projekten', { exact: true }).click();
      await page.locator('.workload-projects').getByRole('button', { name: 'API Migration hinzufügen', exact: true }).click();
      const category = page.getByLabel('Maintenance – Prozentanteil', { exact: true });
      const project = page.getByLabel('Project work: API Migration – Prozentanteil', { exact: true });
      for (const input of [category, project]) {
        for (const value of ['0', '43', '100']) {
          await input.fill(value);
          await input.hover();
          await expect(input).toBeFocused();
          await expect(input).toHaveValue(value);
          await expect(input).toHaveCSS('text-align', 'right');
          // A fixed, nonshrinking control must fit three digits plus padding;
          // native steppers cannot eat the text area at compact widths.
          await expect(input).toHaveCSS('flex-shrink', '0');
          const dimensions = await input.evaluate(element => {
            const style = getComputedStyle(element);
            const canvas = document.createElement('canvas').getContext('2d');
            canvas.font = `${style.fontSize} ${style.fontFamily}`;
            const box = element.getBoundingClientRect();
            const suffix = element.parentElement.querySelector('span').getBoundingClientRect();
            return {
              width: box.width,
              textSpace: element.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
              digits: canvas.measureText('100').width,
              right: box.right,
              suffixLeft: suffix.left,
            };
          });
          expect(dimensions.width).toBeGreaterThanOrEqual(76);
          expect(dimensions.textSpace).toBeGreaterThanOrEqual(dimensions.digits + 8);
          expect(dimensions.suffixLeft).toBeGreaterThan(dimensions.right);
        }
        await input.fill('43');
      }
      const projectName = await project.evaluate(element => {
        const label = element.closest('[data-workload-project-row]').querySelector('label');
        const style = getComputedStyle(label);
        const canvas = document.createElement('canvas').getContext('2d');
        canvas.font = `${style.fontSize} ${style.fontFamily}`;
        return { width: label.getBoundingClientRect().width, needed: canvas.measureText(label.textContent.trim()).width + 18 };
      });
      expect(projectName.width).toBeGreaterThanOrEqual(projectName.needed);
      await expect(category).toHaveCSS('appearance', 'textfield');
      await expect(project).toHaveCSS('appearance', 'textfield');
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      await page.screenshot({ path: testInfo.outputPath('workload-compact-inputs.png'), fullPage: true });
      await category.scrollIntoViewIfNeeded();
      await category.focus();
      await category.press('ArrowUp');
      await expect(category).toHaveValue('44');
      await category.press('ArrowDown');
      await expect(category).toHaveValue('43');
    });
  }

  test('workload donut visualizes project shares without double counting categories', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'member1');
    await page.goto('/profile/workload/');
    await page.getByLabel('Maintenance percentage', { exact: true }).fill('30');
    await page.getByLabel('Project work percentage', { exact: true }).fill('60');
    await page.getByLabel('Meetings percentage', { exact: true }).fill('10');
    await page.getByText('Optional project breakdown', { exact: true }).click();
    const body = page.locator('.workload-project-body');
    await body.getByRole('button', { name: 'Add API Migration', exact: true }).click();
    const api = page.getByLabel('Project work: API Migration percentage', { exact: true });
    await api.fill('40');
    const donut = page.locator('[data-workload-donut]');
    const arc = donut.getByRole('button', { name: 'Project work: API Migration: 40%', exact: true });
    await expect(arc).toBeVisible();
    await expect(arc).toHaveAttribute('data-percentage', '40');
    await expect(arc).toHaveAttribute('stroke-dashoffset', '-30.2');
    await expect(page.locator('[data-workload-project-ring-remainder]')).toHaveAttribute('data-percentage', '20');
    const legend = page.locator('[data-workload-project-legend]');
    await expect(legend).toContainText('API Migration');
    await expect(legend).toContainText('40%');
    await expect(legend).toContainText('Unspecified: 20%');
    await page.getByText('Optional project breakdown', { exact: true }).click();
    await expect(api).toBeHidden();
    await expect(arc).toBeVisible();
    await arc.focus();
    await arc.press('Enter');
    await expect(api).toBeFocused();
    await expect(arc).toHaveClass(/is-highlighted/);
    await body.getByLabel('Show all projects', { exact: true }).check();
    await body.getByRole('button', { name: 'Add Onboarding revamp', exact: true }).click();
    await page.getByLabel('Project work: Onboarding revamp percentage', { exact: true }).fill('15');
    await expect(donut.getByRole('button', { name: 'Project work: Onboarding revamp: 15%', exact: true })).toBeVisible();
    await expect(page.locator('[data-workload-project-ring-remainder]')).toHaveAttribute('data-percentage', '5');
    await expect(page.locator('[data-workload-center-value]')).toHaveText('100%');
    await api.fill('65');
    await expect(page.locator('[data-workload-project-slice]:visible')).toHaveCount(0);
    await api.fill('40');
    await page.getByRole('button', { name: 'Save estimate', exact: true }).click();
    await expect(page.locator('#workload-status')).toContainText('Estimate saved');
    await expect(arc).toBeVisible();
    await page.reload();
    await expect(arc).toBeVisible();
    await body.getByRole('button', { name: 'Remove API Migration', exact: true }).click();
    await expect(arc).toBeHidden();
    await expect(legend.locator('[data-workload-project-legend-item]:visible')).toHaveCount(1);
    await expect(legend.locator('[data-workload-project-legend-item]:visible')).toContainText('Onboarding revamp');
    await expect(page.locator('[data-workload-project-ring-remainder]')).toHaveAttribute('data-percentage', '45');
  });

  for (const [layout, viewport] of Object.entries({
    desktop: { width: 1280, height: 1000 },
    mobile: { width: 390, height: 844 },
  })) {
    test(`workload project chips add and remove only selected allocation rows on ${layout}`, async ({ appPage: page }) => {
      await enableWorkload(page);
      await signInAs(page, 'member1');
      await page.setViewportSize(viewport);
      await page.goto('/profile/workload/');
      await page.getByLabel('Maintenance percentage', { exact: true }).fill('30');
      await page.getByLabel('Project work percentage', { exact: true }).fill('60');
      await page.getByLabel('Meetings percentage', { exact: true }).fill('10');
      await page.getByText('Optional project breakdown', { exact: true }).click();
      const body = page.locator('.workload-project-body');
      const rows = body.locator('[data-workload-project-row]:visible');
      const api = page.getByLabel('Project work: API Migration percentage', { exact: true });
      const onboarding = page.getByLabel('Project work: Onboarding revamp percentage', { exact: true });
      const addApi = body.getByRole('button', { name: 'Add API Migration', exact: true });
      await expect(rows).toHaveCount(0);
      await expect(body.getByText('Percentages of your total workload', { exact: true })).toBeVisible();
      await expect(body.locator('[data-workload-project-add]:visible')).toHaveCount(2);
      await body.getByLabel('Show all projects', { exact: true }).check();
      await expect(body.locator('[data-workload-project-add]:visible')).toHaveCount(3);
      await addApi.click();
      await expect(rows).toHaveCount(1);
      await expect(api).toBeFocused();
      await expect(api).toHaveValue('0');
      await expect(addApi).toBeHidden();
      await api.fill('40');
      await body.getByRole('button', { name: 'Add Onboarding revamp', exact: true }).click();
      await onboarding.fill('15');
      await expect(page.locator('[data-workload-project-summary]')).toHaveText('55% assigned · 5% unspecified');
      await body.getByRole('button', { name: 'Remove API Migration', exact: true }).click();
      await expect(rows).toHaveCount(1);
      await expect(api).toBeHidden();
      await expect(api).toBeDisabled();
      await expect(addApi).toBeFocused();
      await expect(onboarding).toHaveValue('15');
      await expect(page.locator('[data-workload-project-summary]')).toHaveText('15% assigned · 45% unspecified');
      await addApi.press('Enter');
      await expect(api).toBeFocused();
      await expect(api).toHaveValue('0');
      await api.fill('20');
      await page.getByRole('button', { name: 'Save estimate', exact: true }).click();
      await expect(page.locator('#workload-status')).toContainText('Estimate saved');
      await expect(rows).toHaveCount(2);
      await expect(body.locator('[data-workload-project-add]:visible')).toHaveCount(1);
      await page.reload();
      await expect(rows).toHaveCount(2);
      await expect(api).toHaveValue('20');
      await expect(onboarding).toHaveValue('15');
      await body.getByRole('button', { name: 'Remove API Migration', exact: true }).click();
      await body.getByRole('button', { name: 'Remove Onboarding revamp', exact: true }).click();
      await expect(page.locator('[data-workload-project-summary]')).toHaveText('0% assigned · 60% unspecified');
      await page.getByRole('button', { name: 'Save estimate', exact: true }).click();
      await expect(page.locator('#workload-status')).toContainText('Estimate saved');
      await page.reload();
      await page.getByText('Optional project breakdown', { exact: true }).click();
      await expect(rows).toHaveCount(0);
      await expect(body.locator('[data-workload-project-add]:visible')).toHaveCount(2);
      await expect(page.locator('[data-workload-history]').first().locator('span[title^="Project work:"]')).not.toHaveAttribute('title', /API Migration:/);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
  }

  for (const [layout, viewport] of Object.entries({
    desktop: { width: 1280, height: 1000 },
    mobile: { width: 390, height: 844 },
  })) {
    test(`workload sliders keep dragging and focus stable across preview changes on ${layout}`, async ({ appPage: page }) => {
      await enableWorkload(page);
      await signInAs(page, 'member1');
      await page.setViewportSize(viewport);
      await page.goto('/profile/workload/');
      await page.getByLabel('Maintenance percentage', { exact: true }).fill('30');
      await page.getByLabel('Project work percentage', { exact: true }).fill('60');
      await page.getByLabel('Meetings percentage', { exact: true }).fill('10');
      await page.getByText('Optional project breakdown', { exact: true }).click();
      await page.locator('.workload-projects').getByRole('button', { name: 'Add API Migration', exact: true }).click();
      await page.getByLabel('Project work: API Migration percentage', { exact: true }).fill('40');
      await page.getByText('Optional project breakdown', { exact: true }).click();
      const slider = page.getByRole('slider', { name: 'Meetings allocation', exact: true });
      await slider.scrollIntoViewIfNeeded();
      const box = await slider.boundingBox();
      const x = percentage => box.x + 9 + (box.width - 18) * percentage / 100;
      const y = box.y + box.height / 2;
      let submissions = 0;
      page.on('request', request => { if (request.url().endsWith('/profile/workload/save/')) submissions++; });
      await slider.evaluate(element => { window.draggedWorkloadSlider = element; });
      await page.mouse.move(x(10), y);
      await page.mouse.down();
      for (const value of [5, 20, 0, 10]) {
        await page.mouse.move(x(value), y, { steps: 5 });
        await expect(slider).toBeFocused();
        await expect(slider).toHaveValue(String(value));
        await expect(page.getByLabel('Meetings percentage', { exact: true })).toHaveValue(String(value));
        expect((await slider.boundingBox()).y).toBe(box.y);
        expect(await slider.evaluate(element => element === window.draggedWorkloadSlider)).toBe(true);
      }
      await page.mouse.up();
      expect(submissions).toBe(0);
      await expect(slider).toHaveAttribute('id', /workload-slider-category_\d+/);
    });
  }

  test('workload project rings align with each project-enabled category', async ({ appPage: page }) => {
    await enableWorkload(page);
    const maintenanceSetting = page.locator('[data-workload-category]', { has: page.locator('input[value="Maintenance"]') });
    await maintenanceSetting.getByLabel('Allow project breakdown', { exact: true }).check();
    await expect(maintenanceSetting).toHaveAttribute('data-supports-projects', 'true');
    await signInAs(page, 'member1');
    await page.goto('/profile/workload/');
    await page.getByLabel('Maintenance percentage', { exact: true }).fill('40');
    await page.getByLabel('Project work percentage', { exact: true }).fill('50');
    await page.getByLabel('Meetings percentage', { exact: true }).fill('10');
    for (const [category, project, amount] of [
      ['Maintenance', 'API Migration', '20'],
      ['Project work', 'Infra hardening', '35'],
    ]) {
      const row = page.locator('[data-workload-row]').filter({ has: page.getByLabel(`${category} percentage`, { exact: true }) });
      await row.getByText('Optional project breakdown', { exact: true }).click();
      await row.getByRole('button', { name: `Add ${project}`, exact: true }).click();
      await page.getByLabel(`${category}: ${project} percentage`, { exact: true }).fill(amount);
    }
    const donut = page.locator('[data-workload-donut]');
    await expect(donut.getByRole('button', { name: 'Maintenance: API Migration: 20%', exact: true })).toHaveAttribute('stroke-dashoffset', '-0.2');
    const projectWorkArc = donut.getByRole('button', { name: 'Project work: Infra hardening: 35%', exact: true });
    await expect(projectWorkArc).toHaveAttribute('stroke-dashoffset', '-40.2');
    await expect(page.locator('[data-workload-project-ring-remainder]')).toHaveCount(2);
    await expect(page.locator('[data-workload-project-ring-remainder]').first()).toHaveAttribute('data-percentage', '20');
    await expect(page.locator('[data-workload-project-ring-remainder]').last()).toHaveAttribute('data-percentage', '15');
    await expect(page.locator('[data-workload-center-value]')).toHaveText('100%');
    await page.getByLabel('Maintenance: API Migration percentage', { exact: true }).fill('45');
    await expect(page.locator('[data-workload-project-slice]:visible')).toHaveCount(1);
    await expect(projectWorkArc).toBeVisible();
  });

  test('workload project chips preserve zero-valued selections after server validation', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'member1');
    await page.goto('/profile/workload/');
    await page.getByLabel('Maintenance percentage', { exact: true }).fill('30');
    await page.getByLabel('Project work percentage', { exact: true }).fill('60');
    await page.getByLabel('Meetings percentage', { exact: true }).fill('10');
    await page.getByText('Optional project breakdown', { exact: true }).click();
    const body = page.locator('.workload-project-body');
    await body.getByRole('button', { name: 'Add API Migration', exact: true }).click();
    await body.getByLabel('Show all projects', { exact: true }).check();
    await body.getByRole('button', { name: 'Add Onboarding revamp', exact: true }).click();
    const onboarding = page.getByLabel('Project work: Onboarding revamp percentage', { exact: true });
    await onboarding.fill('65');
    // Bypass the disabled Save button to exercise a genuine server error patch.
    await page.locator('#workload-form').evaluate(form => form.requestSubmit());
    await expect(page.getByRole('alert')).toContainText('Project allocations cannot exceed');
    await expect(body.locator('[data-workload-project-row]:visible')).toHaveCount(2);
    await expect(page.getByLabel('Project work: API Migration percentage', { exact: true })).toHaveValue('0');
    await expect(onboarding).toHaveValue('65');
    await expect(body.getByRole('button', { name: 'Add API Migration', exact: true })).toBeHidden();
    await expect(body.getByRole('button', { name: 'Add Infra hardening', exact: true })).toBeVisible();
    await onboarding.fill('15');
    await page.getByRole('button', { name: 'Save estimate', exact: true }).click();
    await expect(page.locator('#workload-status')).toContainText('Estimate saved');
    await expect(body.locator('[data-workload-project-row]:visible')).toHaveCount(1);
    await expect(body.getByRole('button', { name: 'Add API Migration', exact: true })).toBeVisible();
  });

  test('workload SSE saves preserve a focused keyed slider', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'member1');
    await page.goto('/profile/workload/');
    await page.getByLabel('Maintenance percentage', { exact: true }).fill('30');
    await page.getByLabel('Project work percentage', { exact: true }).fill('60');
    await page.getByLabel('Meetings percentage', { exact: true }).fill('10');
    let release;
    const pending = new Promise(resolve => { release = resolve; });
    let received;
    const responseReady = new Promise(resolve => { received = resolve; });
    await page.route('**/profile/workload/save/', async route => {
      const response = await route.fetch();
      received();
      await pending;
      await route.fulfill({ response });
    });
    await page.getByRole('button', { name: 'Save estimate', exact: true }).click();
    await responseReady;
    const slider = page.getByRole('slider', { name: 'Project work allocation', exact: true });
    await slider.focus();
    await slider.evaluate(element => { window.focusedWorkloadSlider = element; });
    release();
    await expect(page.locator('#workload-status')).toContainText('Estimate saved');
    await expect(slider).toBeFocused();
    expect(await slider.evaluate(element => element === window.focusedWorkloadSlider)).toBe(true);
    await expect(slider).toHaveAttribute('id', /workload-slider-category_\d+/);
    await slider.press('ArrowRight');
    await expect(page.getByLabel('Project work percentage', { exact: true })).toHaveValue('61');
    const ids = await page.locator('#workload-content [id]').evaluateAll(elements => elements.map(element => element.id));
    expect(new Set(ids).size).toBe(ids.length);
  });

  test('workload donut center always shows summed category percentages', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'member1');
    await page.goto('/profile/workload/');
    const center = page.locator('[data-workload-center-value]');
    const label = page.locator('[data-workload-center-label]');
    await expect(center).toHaveText('0%');
    await expect(label).toHaveText('allocated');
    for (const [maintenance, projects, meetings, sum] of [
      ['25', '0', '0', '25%'],
      ['25', '60', '0', '85%'],
      ['25', '60', '15', '100%'],
      ['25', '60', '25', '110%'],
      ['101', '0', '0', '101%'],
      ['50.5', '0', '0', '50.5%'],
      ['-1', '0', '0', '-1%'],
      ['', '0', '0', '0%'],
    ]) {
      await page.getByLabel('Maintenance percentage', { exact: true }).fill(maintenance);
      await page.getByLabel('Project work percentage', { exact: true }).fill(projects);
      await page.getByLabel('Meetings percentage', { exact: true }).fill(meetings);
      await expect(center).toHaveText(sum);
      await expect(label).toHaveText('allocated');
    }
    await page.getByLabel('Project work percentage', { exact: true }).fill('60');
    await page.getByText('Optional project breakdown', { exact: true }).click();
    await page.locator('.workload-projects').getByRole('button', { name: 'Add API Migration', exact: true }).click();
    await page.getByLabel('Project work: API Migration percentage', { exact: true }).fill('40');
    await expect(center).toHaveText('60%');
  });

  test('workload donut previews sliders, remaining allocation and explicit saves', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'member1');
    await page.goto('/profile/workload/');
    const save = page.getByRole('button', { name: 'Save estimate', exact: true });
    const maintenance = page.getByLabel('Maintenance percentage', { exact: true });
    const slider = page.getByRole('slider', { name: 'Maintenance allocation', exact: true });
    const donut = page.locator('[data-workload-donut]');
    await expect(donut).toBeVisible();
    await expect(page.locator('[data-workload-feedback]')).toHaveText('100% left to allocate');
    await expect(save).toBeDisabled();
    await slider.focus();
    await slider.press('ArrowRight');
    await expect(maintenance).toHaveValue('1');
    await maintenance.fill('25');
    await expect(slider).toHaveValue('25');
    await page.getByLabel('Project work percentage', { exact: true }).fill('60');
    await expect(page.locator('[data-workload-feedback]')).toHaveText('15% left to allocate');
    await expect(page.locator('[data-workload-remainder]')).toHaveAttribute('data-percentage', '15');
    await page.locator('[data-workload-row]').filter({ has: page.getByLabel('Meetings percentage', { exact: true }) }).getByRole('button', { name: 'Fill remaining 15%', exact: true }).click();
    await expect(page.getByLabel('Meetings percentage', { exact: true })).toHaveValue('15');
    await expect(page.locator('[data-workload-feedback]')).toHaveText('100% allocated');
    await expect(save).toBeEnabled();
    const slice = donut.getByRole('button', { name: 'Maintenance: 25%', exact: true });
    await slice.focus();
    await slice.press('Enter');
    await expect(maintenance).toBeFocused();
    await expect(slice).toHaveClass(/is-highlighted/);
    await page.getByLabel('Meetings percentage', { exact: true }).fill('25');
    await expect(page.locator('[data-workload-feedback]')).toHaveText('10% over — reduce an allocation');
    await expect(save).toBeDisabled();
    await expect(maintenance).toHaveValue('25');
    await expect(page.getByLabel('Project work percentage', { exact: true })).toHaveValue('60');
    await expect(page.locator('[data-workload-history]')).toHaveCount(0);
    await page.getByLabel('Meetings percentage', { exact: true }).fill('15');
    await save.click();
    await expect(page.locator('#workload-status')).toContainText('Estimate saved');
    await expect(page.locator('[data-workload-history]')).toHaveCount(1);
    await expect(page.locator('[data-workload-feedback]')).toHaveText('100% allocated');
    await expect(slider).toHaveValue('25');
    await slider.focus();
    await slider.press('ArrowLeft');
    await expect(maintenance).toHaveValue('24');
    await expect(page.locator('[data-workload-feedback]')).toHaveText('1% left to allocate');
    await page.getByRole('button', { name: 'Still accurate', exact: true }).click();
    await expect(page.locator('#workload-status')).toContainText('Review date refreshed');
    await expect(maintenance).toHaveValue('25');
    await page.reload();
    await expect(donut.getByRole('button', { name: 'Maintenance: 25%', exact: true })).toBeVisible();
  });

  test('workload preview explains invalid numbers and translates dynamic labels', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'member1');
    await page.goto('/profile/workload/');
    const maintenance = page.getByLabel('Maintenance percentage', { exact: true });
    await maintenance.fill('100');
    await expect(page.getByRole('button', { name: 'Save estimate', exact: true })).toBeEnabled();
    for (const value of ['-1', '101', '50.5', '']) {
      await maintenance.fill(value);
      await expect(page.locator('[data-workload-feedback]')).toHaveText('Enter whole percentages between 0 and 100.');
      await expect(maintenance).toHaveAttribute('aria-invalid', 'true');
      await expect(page.getByRole('button', { name: 'Save estimate', exact: true })).toBeDisabled();
    }
    await page.getByRole('button', { name: 'DE', exact: true }).click();
    await expect(page.locator('[data-workload-feedback]')).toHaveText('100% noch zu verteilen');
    await page.getByLabel('Maintenance – Prozentanteil', { exact: true }).fill('80');
    await expect(page.getByRole('slider', { name: 'Maintenance – Anteil', exact: true })).toHaveValue('80');
    await expect(page.locator('[data-workload-feedback]')).toHaveText('20% noch zu verteilen');
    await expect(page.getByRole('button', { name: 'Verbleibende 20% zuweisen', exact: true })).toHaveCount(3);
    await page.getByText('Optionale Aufteilung nach Projekten', { exact: true }).click();
    await expect(page.locator('[data-workload-project-summary]')).toHaveText('0% zugewiesen · 0% ohne Zuordnung');
    const body = page.locator('.workload-project-body');
    await body.getByRole('button', { name: 'API Migration hinzufügen', exact: true }).click();
    const api = page.getByLabel('Project work: API Migration – Prozentanteil', { exact: true });
    await expect(api).toBeFocused();
    await page.getByLabel('Project work – Prozentanteil', { exact: true }).fill('20');
    await api.fill('10');
    await expect(page.locator('[data-workload-project-legend]')).toContainText('Projekte · äußerer Ring');
    await expect(page.locator('[data-workload-project-legend]')).toContainText('Ohne Zuordnung: 10%');
    await body.getByRole('button', { name: 'API Migration entfernen', exact: true }).click();
    await expect(body.getByRole('button', { name: 'API Migration hinzufügen', exact: true })).toBeFocused();
  });

  test('workload project breakdown previews overall shares and blocks invalid drafts', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'member1');
    await page.goto('/profile/workload/');
    await page.getByLabel('Maintenance percentage', { exact: true }).fill('30');
    await page.getByLabel('Project work percentage', { exact: true }).fill('60');
    await page.getByLabel('Meetings percentage', { exact: true }).fill('10');
    await page.locator('#workload-guidance').getByRole('button', { name: 'API Migration', exact: true }).click();
    const project = page.getByLabel('Project work: API Migration percentage', { exact: true });
    await expect(project).toBeFocused();
    await project.fill('40');
    await expect(page.locator('[data-workload-project-summary]')).toHaveText('40% assigned · 20% unspecified');
    await expect(page.locator('[data-workload-project-segment]').first()).toHaveAttribute('data-percentage', '40');
    await project.fill('65');
    await expect(page.locator('[data-workload-project-error]')).toContainText('Project allocations cannot exceed their category percentage.');
    await expect(page.getByRole('button', { name: 'Save estimate', exact: true })).toBeDisabled();
    await project.fill('40');
    await page.getByLabel('Project work percentage', { exact: true }).fill('35');
    await expect(project).toHaveValue('40');
    await expect(page.locator('[data-workload-project-error]')).toBeVisible();
    await page.getByLabel('Project work percentage', { exact: true }).fill('60');
    await page.getByRole('button', { name: 'Save estimate', exact: true }).click();
    await expect(page.locator('#workload-status')).toContainText('Estimate saved');
    await expect(page.locator('[data-workload-project-summary]')).toHaveText('40% assigned · 20% unspecified');
    await expect(project).toBeVisible();
  });

  test('personal workload is a profile sub-page rather than a sidebar entry', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'member1');
    const menu = page.locator('.drawer-side .menu');
    await expect(menu.getByRole('link', { name: 'My workload', exact: true })).toHaveCount(0);
    const profile = menu.getByRole('link', { name: 'My Profile', exact: true });
    await profile.click();
    await page.waitForURL('/profile/');
    const workload = page.locator('main').getByRole('link', { name: 'My workload', exact: true });
    await expect(workload).toHaveAttribute('href', '/profile/workload/');
    await workload.click();
    await page.waitForURL('/profile/workload/');
    await expect(profile).toHaveClass(/menu-active/);
    await expect(profile).toHaveAttribute('aria-current', 'page');
    await expect(page.getByRole('heading', { name: 'My workload', exact: true })).toBeVisible();
    await page.getByLabel('Maintenance percentage', { exact: true }).fill('30');
    await page.getByLabel('Project work percentage', { exact: true }).fill('60');
    await page.getByLabel('Meetings percentage', { exact: true }).fill('10');
    await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/profile/workload/save/') && response.request().method() === 'POST'),
      page.getByRole('button', { name: 'Save estimate', exact: true }).click(),
    ]);
    await expect(page.locator('#workload-status')).toContainText('Estimate saved.');
    await page.locator('main').getByRole('link', { name: 'My profile', exact: true }).click();
    await page.waitForURL('/profile/');
    await page.getByRole('button', { name: 'DE', exact: true }).click();
    await expect(page.locator('main').getByRole('link', { name: 'Meine Arbeitsverteilung', exact: true })).toBeVisible();
    await page.locator('main').getByRole('link', { name: 'Meine Arbeitsverteilung', exact: true }).click();
    await page.waitForURL('/profile/workload/');
    await expect(menu.getByRole('link', { name: 'Meine Arbeitsverteilung', exact: true })).toHaveCount(0);
    await expect(menu.getByRole('link', { name: 'Mein Profil', exact: true })).toHaveClass(/menu-active/);
    await expect(page.getByRole('heading', { name: 'Meine Arbeitsverteilung', exact: true })).toBeVisible();
    await expect(page.locator('main').getByRole('link', { name: 'Mein Profil', exact: true })).toHaveAttribute('href', '/profile/');
  });

  test('profile workload sub-page respects participation and redirects old personal links', async ({ appPage: page }) => {
    await enableWorkload(page);
    await page.goto('/profile/');
    await expect(page.locator('main').getByRole('link', { name: 'My workload', exact: true })).toHaveCount(0);
    expect((await page.goto('/profile/workload/')).status()).toBe(403);
    await page.goto('/');
    await signInAs(page, 'member1');
    await page.goto('/workload/');
    await expect(page).toHaveURL(/\/profile\/workload\/$/);
    await page.goto('/');
    await signInAs(page, 'demo');
    await page.goto('/workspaces/workload/');
    const member = page.locator('[data-workload-member="member1"]');
    await member.getByRole('radio', { name: 'Exempt', exact: true }).check();
    await expect(member).toHaveAttribute('data-participation', 'exempt');
    await signInAs(page, 'member1');
    await page.goto('/profile/');
    await expect(page.locator('main').getByRole('link', { name: 'My workload', exact: true })).toHaveCount(0);
    expect(await postForm(page, '/profile/workload/save/', {})).toBe(403);
    expect((await page.goto('/profile/workload/')).status()).toBe(403);
  });

  test('disabling workload reminders hides cadence immediately and restores its saved value when enabled', async ({ appPage: page }) => {
    await enableWorkload(page);
    const automatic = page.getByRole('switch', { name: 'Show automatic workload check-in dialogs', exact: true });
    const cadence = page.getByLabel('Ask again after (days)', { exact: true });
    await cadence.fill('9');
    await cadence.press('Tab');
    await expect(page.locator('#workload-checkin-cadence')).toHaveAttribute('data-interval-days', '9');
    await automatic.uncheck();
    await expect(page.locator('[data-workload-setting="workload_checkin_enabled"]')).toHaveAttribute('data-enabled', 'false');
    await expect(cadence).toHaveCount(0);
    await page.reload();
    await expect(cadence).toHaveCount(0);
    await automatic.check();
    await expect(cadence).toHaveValue('9');
    await expect(page.getByRole('switch', { name: 'Include members by default', exact: true })).toBeChecked();
    await expect(page.getByRole('switch', { name: 'Include PMs by default', exact: true })).not.toBeChecked();
  });

  test('disabling workload check-ins without a modal does not patch a missing target', async ({ appPage: page }) => {
    const errors = [];
    page.on('console', message => {
      if (['error', 'warning'].includes(message.type())) errors.push(message.text());
    });
    page.on('pageerror', error => errors.push(error.message));
    await enableWorkload(page);
    await expect(page.locator('#workload-checkin-dialog')).toHaveCount(0); // PM is exempt.
    await page.getByRole('switch', { name: 'Show automatic workload check-in dialogs', exact: true }).uncheck();
    await expect(page.locator('[data-workload-setting="workload_checkin_enabled"]')).toHaveAttribute('data-enabled', 'false');
    await page.getByRole('switch', { name: 'Enable workload reporting', exact: true }).uncheck();
    await expect(page.locator('[data-workload-setting="workload_enabled"]')).toHaveAttribute('data-enabled', 'false');
    await page.reload();
    expect(errors.filter(error => error.includes('PatchElementsNoTargetsFound'))).toEqual([]);
  });

  test('workspace workload check-in cadence uses the configured number of days and validates changes', async ({ appPage: page }) => {
    await enableWorkload(page);
    const cadence = page.getByLabel('Ask again after (days)', { exact: true });
    await expect(cadence).toHaveValue('7');
    await signInAs(page, 'member1');
    await submitWorkloadExample(page);
    await ageWorkloadCheckin(6);
    await page.goto('/');
    await expect(page.locator('#workload-checkin-dialog')).toHaveCount(0);
    expect(await postForm(page, '/workspaces/workload/settings/workload_checkin_interval_days/', { workload_checkin_interval_days: '7' })).toBe(403);
    await signInAs(page, 'demo');
    await page.goto('/workspaces/settings/workload/');
    await cadence.fill('1');
    await cadence.press('Tab');
    const committed = page.locator('#workload-checkin-cadence');
    await expect(committed).toHaveAttribute('data-interval-days', '1');
    for (const value of ['', '0', '-1', '366', '1.5', 'abc']) {
      expect(await postForm(page, '/workspaces/workload/settings/workload_checkin_interval_days/', { workload_checkin_interval_days: value })).toBe(400);
    }
    await page.reload();
    await expect(cadence).toHaveValue('1');
    await signInAs(page, 'member1', { keepCheckin: true });
    await expect(page.locator('#workload-checkin-dialog')).toBeVisible();
    await page.keyboard.press('Escape');
    await signInAs(page, 'demo');
    await page.goto('/workspaces/settings/workload/');
    await cadence.fill('14');
    await cadence.press('Tab');
    await expect(committed).toHaveAttribute('data-interval-days', '14');
    await signInAs(page, 'member1', { keepCheckin: true });
    await expect(page.locator('#workload-checkin-dialog')).toHaveCount(0);
    await page.goto('/profile/workload/');
    await expect(page.getByLabel('Maintenance percentage', { exact: true })).toHaveValue('30');
    await expect(page.locator('[data-workload-history]')).toHaveCount(1);
  });

  test('workspace settings control automatic workload check-in dialogs without disabling manual estimates', async ({ appPage: page }) => {
    await enableWorkload(page);
    const automatic = page.getByRole('switch', { name: 'Show automatic workload check-in dialogs', exact: true });
    await expect(automatic).toBeChecked();
    const cadence = page.getByLabel('Ask again after (days)', { exact: true });
    await cadence.fill('14');
    await cadence.press('Tab');
    await expect(page.locator('#workload-checkin-cadence')).toHaveAttribute('data-interval-days', '14');
    const originalWorkspace = await page.locator('#workspace-menu form', { has: page.locator('.workspace-item.active') }).getAttribute('action');
    await automatic.uncheck();
    await expect(page.locator('[data-workload-setting="workload_checkin_enabled"]')).toHaveAttribute('data-enabled', 'false');
    await page.reload();
    await expect(automatic).not.toBeChecked();
    expect(await postForm(page, '/workspaces/workload/settings/workload_checkin_enabled/', { workload_checkin_enabled: 'invalid' })).toBe(400);
    // The preference belongs to this workspace, not the user's account.
    expect(await postForm(page, '/workspaces/', { name: 'Another check-in policy' })).toBe(200);
    await enableWorkload(page);
    await expect(automatic).toBeChecked();
    await expect(cadence).toHaveValue('7');
    expect(await postForm(page, originalWorkspace, {})).toBe(200);
    await page.goto('/workspaces/settings/workload/');
    await expect(automatic).not.toBeChecked();
    await expect(cadence).toHaveCount(0);
    await signInAs(page, 'member1', { keepCheckin: true });
    await expect(page.locator('#workload-checkin-dialog')).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Workload check-in due', exact: true })).toHaveCount(0);
    expect(await postForm(page, '/workspaces/workload/settings/workload_checkin_enabled/', { workload_checkin_enabled: 'on' })).toBe(403);
    await submitWorkloadExample(page);
    await ageWorkloadCheckin();
    await page.goto('/');
    await expect(page.locator('#workload-checkin-dialog')).toHaveCount(0);
    await signInAs(page, 'demo');
    expect(await postForm(page, originalWorkspace, {})).toBe(200);
    await page.goto('/workspaces/settings/workload/');
    await automatic.check();
    await expect(page.locator('[data-workload-setting="workload_checkin_enabled"]')).toHaveAttribute('data-enabled', 'true');
    await expect(cadence).toHaveValue('14');
    await signInAs(page, 'member1', { keepCheckin: true });
    await expect(page.locator('#workload-checkin-dialog')).toBeVisible();
    await expect(page.locator('[data-workload-percentage]').first()).toHaveValue('');
    await expect(page.locator('[data-workload-previous]').first()).toHaveText('Use previous 30%');
  });

  test('workload settings switches save independently and refresh categories and navigation without reload', async ({ appPage: page }) => {
    await page.goto('/workspaces/workload/');
    await expect(page).toHaveURL(/\/workspaces\/settings\/workload\/$/);
    await expect(page.getByRole('switch')).toHaveCount(1);
    await expect(page.getByRole('button', { name: 'Save workload settings' })).toHaveCount(0);
    const enabled = page.getByRole('switch', { name: 'Enable workload reporting', exact: true });
    const members = page.getByRole('switch', { name: 'Include members by default', exact: true });
    const pms = page.getByRole('switch', { name: 'Include PMs by default', exact: true });
    const setting = name => page.locator(`[data-workload-setting="workload_${name}"]`);
    await expect(enabled).not.toBeChecked();
    await expect(members).toHaveCount(0);
    await expect(pms).toHaveCount(0);
    let navigations = 0;
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++; });
    await enabled.check();
    await expect(setting('enabled')).toHaveAttribute('data-enabled', 'true');
    await expect(members).toBeChecked();
    await expect(pms).not.toBeChecked();
    await members.uncheck();
    await expect(setting('members_included')).toHaveAttribute('data-enabled', 'false');
    await pms.check();
    await expect(setting('pms_included')).toHaveAttribute('data-enabled', 'true');
    await expect(page.getByRole('link', { name: 'My workload', exact: true })).toHaveCount(0);
    await enabled.check();
    await expect(setting('enabled')).toHaveAttribute('data-enabled', 'true');
    await expect(page.locator('#workload-categories-body tr')).toHaveCount(3);
    await expect(members).not.toBeChecked();
    await expect(pms).toBeChecked();
    await expect(page.getByRole('link', { name: 'My workload', exact: true })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Workload overview', exact: true })).toBeVisible();
    const toast = page.locator('#toast-slot .workload-settings-toast');
    await expect(toast).toContainText('Workload settings saved.');
    await toast.getByRole('button', { name: 'Dismiss' }).click();
    await expect(toast).toHaveCount(0);
    await enabled.uncheck();
    await expect(setting('enabled')).toHaveAttribute('data-enabled', 'false');
    await expect(page.getByRole('link', { name: 'My workload', exact: true })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Workload overview', exact: true })).toHaveCount(0);
    expect(navigations).toBe(0);
    await page.reload();
    await expect(enabled).not.toBeChecked();
    await expect(members).toHaveCount(0);
    await expect(pms).toHaveCount(0);
    await enabled.check();
    await expect(setting('enabled')).toHaveAttribute('data-enabled', 'true');
    await expect(members).not.toBeChecked();
    await expect(pms).toBeChecked();
    await expect(page.locator('#workload-categories-body tr')).toHaveCount(3);
    await pms.uncheck();
    await expect(setting('pms_included')).toHaveAttribute('data-enabled', 'false');
    await expect(page.getByRole('link', { name: 'My workload', exact: true })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Workload overview', exact: true })).toBeVisible();
  });

  test('workload settings switches validate values and respect workspace PM permissions', async ({ appPage: page }) => {
    await page.goto('/workspaces/workload/');
    await expect(page.getByRole('switch')).toHaveCount(1);
    const url = '/workspaces/workload/settings/workload_enabled/';
    expect((await page.request.get(url)).status()).toBe(405);
    expect(await postForm(page, url, { workload_enabled: 'invalid' })).toBe(400);
    expect(await postForm(page, '/workspaces/workload/settings/name/', { name: 'Changed' })).toBe(400);
    await signInAs(page, 'member1');
    expect(await postForm(page, url, { workload_enabled: 'on' })).toBe(403);
    await signInAs(page, 'pm2');
    expect(await postForm(page, url, { workload_enabled: 'on' })).toBe(200);
    await signInAs(page, 'demo');
    await page.goto('/workspaces/workload/');
    await expect(page.getByRole('switch', { name: 'Enable workload reporting', exact: true })).not.toBeChecked();
    expect(await postForm(page, url, { workload_enabled: 'on', workload_members_included: '', workload_pms_included: 'on' })).toBe(200);
    await page.reload();
    await expect(page.getByRole('switch', { name: 'Enable workload reporting', exact: true })).toBeChecked();
    await expect(page.getByRole('switch', { name: 'Include members by default', exact: true })).toBeChecked();
    await expect(page.getByRole('switch', { name: 'Include PMs by default', exact: true })).not.toBeChecked();
  });

  test('workload participation table saves independent radio choices without navigation', async ({ appPage: page }) => {
    await enableWorkload(page);
    const table = page.getByRole('table', { name: 'Participation overrides', exact: true });
    await expect(table).toBeVisible();
    await expect(table.getByRole('columnheader')).toHaveText(['Person', 'Inherit', 'Included', 'Exempt']);
    const member = table.locator('[data-workload-member="member1"]');
    const manager = table.locator('[data-workload-member="demo"]');
    await expect(member.getByRole('radio')).toHaveCount(3);
    await expect(member.getByRole('radio', { name: 'Inherit', exact: true })).toBeChecked();
    await expect(manager.getByRole('radio', { name: 'Inherit', exact: true })).toBeChecked();
    let navigations = 0;
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++; });
    await member.getByRole('radio', { name: 'Exempt', exact: true }).check();
    await expect(member).toHaveAttribute('data-participation', 'exempt');
    const toast = page.locator('#toast-slot .workload-participation-toast');
    await expect(toast).toBeVisible();
    await expect(toast).toContainText('member1');
    await expect(toast).toContainText('Participation saved.');
    await manager.getByRole('radio', { name: 'Included', exact: true }).check();
    await expect(manager).toHaveAttribute('data-participation', 'included');
    await expect(page.getByRole('link', { name: 'My workload', exact: true })).toHaveCount(0);
    await expect(member.getByRole('radio', { name: 'Exempt', exact: true })).toBeChecked();
    await manager.getByRole('radio', { name: 'Exempt', exact: true }).check();
    await expect(manager).toHaveAttribute('data-participation', 'exempt');
    await expect(page.getByRole('link', { name: 'My workload', exact: true })).toHaveCount(0);
    await member.getByRole('radio', { name: 'Included', exact: true }).check();
    await expect(member).toHaveAttribute('data-participation', 'included');
    await member.getByRole('radio', { name: 'Inherit', exact: true }).check();
    await expect(member).toHaveAttribute('data-participation', 'inherit');
    await expect(manager.getByRole('radio', { name: 'Exempt', exact: true })).toBeChecked();
    await expect(table.getByRole('combobox')).toHaveCount(0);
    await expect(table.getByRole('button', { name: 'Save participation' })).toHaveCount(0);
    expect(navigations).toBe(0);
    await page.reload();
    await expect(member.getByRole('radio', { name: 'Inherit', exact: true })).toBeChecked();
    await expect(manager.getByRole('radio', { name: 'Exempt', exact: true })).toBeChecked();
  });

  test('workload participation radio table supports German labels and keyboard selection', async ({ appPage: page }) => {
    await enableWorkload(page);
    await page.getByRole('button', { name: 'DE', exact: true }).click();
    await expect(page.getByRole('switch', { name: 'Meldung der Arbeitsverteilung aktivieren', exact: true })).toBeChecked();
    await expect(page.getByRole('switch', { name: 'Mitglieder standardmäßig einbeziehen', exact: true })).toBeChecked();
    const pmDefault = page.getByRole('switch', { name: 'PMs standardmäßig einbeziehen', exact: true });
    await pmDefault.check();
    await expect(page.locator('[data-workload-setting="workload_pms_included"]')).toHaveAttribute('data-enabled', 'true');
    await expect(page.locator('#toast-slot .workload-settings-toast')).toContainText('Einstellungen zur Arbeitsverteilung gespeichert.');
    await pmDefault.uncheck();
    await expect(page.locator('[data-workload-setting="workload_pms_included"]')).toHaveAttribute('data-enabled', 'false');
    const table = page.getByRole('table', { name: 'Individuelle Teilnahme-Einstellungen', exact: true });
    await expect(table).toBeVisible();
    await expect(table.getByRole('columnheader')).toHaveText(['Person', 'Standard übernehmen', 'Einbezogen', 'Ausgenommen']);
    const manager = table.locator('[data-workload-member="demo"]');
    await manager.getByRole('radio', { name: 'Standard übernehmen', exact: true }).press('ArrowRight');
    await expect(manager).toHaveAttribute('data-participation', 'included');
    await expect(manager.getByRole('radio', { name: 'Einbezogen', exact: true })).toBeChecked();
    await expect(page.locator('#toast-slot .workload-participation-toast')).toContainText('Teilnahme gespeichert.');
    await manager.getByRole('radio', { name: 'Einbezogen', exact: true }).press('ArrowRight');
    await expect(manager).toHaveAttribute('data-participation', 'exempt');
    await expect(manager.getByRole('radio', { name: 'Ausgenommen', exact: true })).toBeChecked();
    await expect(table.locator('[data-workload-member="member1"]').getByRole('radio', { name: 'Standard übernehmen', exact: true })).toBeChecked();
  });

  test('workload participation radio editing validates values and enforces workspace PM permissions', async ({ appPage: page }) => {
    await enableWorkload(page);
    const member = page.locator('[data-workload-member="member1"]');
    await expect(member.getByRole('radio', { name: 'Inherit', exact: true })).toBeVisible();
    const membershipId = await member.getAttribute('data-membership-id');
    const url = `/workspaces/workload/participation/${membershipId}/`;
    expect((await page.request.get(url)).status()).toBe(405);
    expect(await postForm(page, url, { participation: 'invalid' })).toBe(400);
    await page.reload();
    await expect(member).toHaveAttribute('data-participation', 'inherit');
    await signInAs(page, 'member1');
    expect(await postForm(page, url, { participation: 'exempt' })).toBe(403);
    await signInAs(page, 'pm2');
    expect(await postForm(page, url, { participation: 'exempt' })).toBe(404);
    await signInAs(page, 'demo');
    await page.goto('/workspaces/workload/');
    await expect(member.getByRole('radio', { name: 'Inherit', exact: true })).toBeChecked();
    expect(await postForm(page, url, { participation: 'exempt' })).toBe(200);
    await page.reload();
    await expect(member.getByRole('radio', { name: 'Exempt', exact: true })).toBeChecked();
    await signInAs(page, 'member1');
    expect((await page.goto('/workload/')).status()).toBe(403);
  });

  test('workload category deletion confirms removal and preserves snapshot names and project breakdowns', async ({ appPage: page }) => {
    await enableWorkload(page);
    const categoryId = await page.locator('[data-workload-category]', { has: page.locator('input[value="Project work"]') }).getAttribute('data-workload-category');
    const row = page.locator(`[data-workload-category="${categoryId}"]`);
    await expect(row.getByRole('button', { name: 'Delete category', exact: true })).toBeVisible();
    await signInAs(page, 'member1');
    await submitWorkloadExample(page);
    await signInAs(page, 'demo');
    await page.goto('/workspaces/workload/');
    const categoryName = 'Delivery\'s "project work"';
    await row.getByLabel('Category name', { exact: true }).fill(categoryName);
    await row.getByLabel('Category name', { exact: true }).press('Tab');
    await expect(row).toHaveAttribute('data-name', categoryName);
    page.once('dialog', async dialog => {
      expect(dialog.message()).toContain(categoryName);
      expect(dialog.message()).toContain('Existing estimates and history will be preserved.');
      await dialog.dismiss();
    });
    await row.getByRole('button', { name: 'Delete category', exact: true }).click();
    await expect(row).toBeVisible();
    await expect(page.locator('#toast-slot .workload-category-deleted-toast')).toHaveCount(0);
    page.once('dialog', dialog => dialog.accept());
    await row.getByRole('button', { name: 'Delete category', exact: true }).click();
    await expect(row).toHaveCount(0);
    const toast = page.locator('#toast-slot .workload-category-deleted-toast');
    await expect(toast).toBeVisible();
    await expect(toast).toContainText(categoryName);
    await expect(toast).toContainText('Category deleted.');
    await toast.getByRole('button', { name: 'Dismiss' }).click();
    await page.reload();
    await expect(row).toHaveCount(0);
    await expect(page.locator('[data-workload-category]')).toHaveCount(2);
    await page.goto('/workload/overview/');
    await expect(page.locator('[data-workload-user="member1"] span[title^="Project work:"]')).toHaveAttribute('title', /Project work: 60%\nAPI Migration: 40%/);
    await expect(page.locator('#workload-averages')).toContainText('Project work: 60%');
    await signInAs(page, 'member1');
    await page.goto('/workload/');
    await expect(page.getByLabel('Project work percentage', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel(`${categoryName} percentage`, { exact: true })).toHaveCount(0);
    const latestProject = page.locator('[data-workload-history]').first().locator('span[title^="Project work:"]');
    await expect(latestProject).toHaveAttribute('title', /Project work: 60%\nAPI Migration: 40%/);
    await expect(page.locator('#workload-total')).toHaveText('40%');
    await page.getByRole('button', { name: 'Still accurate', exact: true }).click();
    await expect(page.locator('#workload-status')).toContainText('Review date refreshed');
    await expect(latestProject).toHaveAttribute('title', /API Migration: 40%/);
    await expect(page.locator('[data-workload-history]')).toHaveCount(2);
    await expect(page.getByRole('button', { name: 'Save estimate', exact: true })).toBeDisabled();
    await expect(page.locator('[data-workload-feedback]')).toHaveText('60% left to allocate');
    await page.getByLabel('Maintenance percentage', { exact: true }).fill('90');
    await page.getByRole('button', { name: 'Save estimate', exact: true }).click();
    await expect(page.locator('[data-workload-history]').first().locator('span[title^="Maintenance:"]')).toHaveAttribute('title', 'Maintenance: 90%');
    await expect(page.locator('[data-workload-history]').first().locator('span[title^="Project work:"]')).toHaveCount(0);
    await expect(page.locator('[data-workload-history]')).toHaveCount(3);
    await expect(page.locator('[data-workload-history]').last().locator('span[title^="Project work:"]')).toHaveAttribute('title', /Project work: 60%/);
    const history = page.locator('[data-workload-history]').last();
    await expect(history).not.toContainText('API Migration: 40%');
    await expect(history.locator('span[title^="Project work:"]')).toHaveAttribute('title', 'Project work: 60%\nAPI Migration: 40%\nUnspecified project work: 20%');
  });

  test('workload category deletion is POST-only, PM-only and workspace scoped', async ({ appPage: page }) => {
    await enableWorkload(page);
    const row = page.locator('[data-workload-category]').first();
    await expect(row.getByRole('button', { name: 'Delete category', exact: true })).toBeVisible();
    const categoryId = await row.getAttribute('data-workload-category');
    const url = `/workspaces/workload/categories/${categoryId}/delete/`;
    expect((await page.request.get(url)).status()).toBe(405);
    await signInAs(page, 'member1');
    expect(await postForm(page, url, {})).toBe(403);
    await signInAs(page, 'pm2');
    expect(await postForm(page, url, {})).toBe(404);
    await signInAs(page, 'demo');
    await page.goto('/workspaces/workload/');
    await expect(page.locator(`[data-workload-category="${categoryId}"]`)).toBeVisible();
    expect(await postForm(page, url, {})).toBe(200);
    expect(await postForm(page, url, {})).toBe(404);
    await page.reload();
    await expect(page.locator(`[data-workload-category="${categoryId}"]`)).toHaveCount(0);
    await expect(page.locator('[data-workload-category]')).toHaveCount(2);
    const add = page.locator('#workload-new-category');
    await add.getByLabel('New category', { exact: true }).fill('Maintenance');
    await add.getByRole('button', { name: 'Add category' }).click();
    const replacement = page.locator('[data-workload-category]', { has: page.locator('input[value="Maintenance"]') });
    await expect(replacement).toHaveAttribute('data-active', 'true');
    expect(await replacement.getAttribute('data-workload-category')).not.toBe(categoryId);
  });

  test('workload new category row is inside the table and uses the same columns', async ({ appPage: page }) => {
    await enableWorkload(page);
    const table = page.getByRole('table', { name: 'Categories', exact: true });
    const add = table.locator('#workload-new-category');
    await expect(add).toBeVisible();
    await expect(table.getByRole('columnheader')).toHaveText(['Category name', 'Active', 'Allow project breakdown']);
    await expect(add.locator('td')).toHaveCount(3);
    await expect(add.getByLabel('Active', { exact: true })).toBeChecked();
    let navigations = 0;
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++; });
    await add.getByLabel('New category', { exact: true }).fill('Support');
    await add.getByLabel('Active', { exact: true }).uncheck();
    await add.getByLabel('Allow project breakdown', { exact: true }).check();
    await add.getByRole('button', { name: 'Add category' }).click();
    const saved = table.locator('[data-workload-category]', { has: page.locator('input[value="Support"]') });
    await expect(saved).toHaveAttribute('data-active', 'false');
    await expect(saved).toHaveAttribute('data-supports-projects', 'true');
    await expect(table.locator('[data-workload-category]')).toHaveCount(4);
    const toast = page.locator('#toast-slot .workload-category-toast');
    await expect(toast).toContainText('Support');
    await expect(toast).toContainText('Category saved.');
    await expect(add.getByLabel('New category', { exact: true })).toHaveValue('');
    await expect(add.getByLabel('Active', { exact: true })).toBeChecked();
    await expect(add.getByLabel('Allow project breakdown', { exact: true })).not.toBeChecked();
    await toast.getByRole('button', { name: 'Dismiss' }).click();
    await add.getByLabel('New category', { exact: true }).fill('Support');
    await add.getByRole('button', { name: 'Add category' }).click();
    await expect(add.locator('td').first().getByRole('alert')).toContainText('already exists');
    await expect(add.getByLabel('New category', { exact: true })).toHaveValue('Support');
    await expect(table.locator('[data-workload-category]')).toHaveCount(4);
    await expect(toast).toHaveCount(0);
    expect(navigations).toBe(0);
    await page.reload();
    await expect(saved).toHaveAttribute('data-active', 'false');
    await expect(saved).toHaveAttribute('data-supports-projects', 'true');
  });
  test('workload category table saves direct edits without navigating', async ({ appPage: page }) => {
    await enableWorkload(page);
    const table = page.getByRole('table', { name: 'Categories', exact: true });
    await expect(table).toBeVisible();
    await expect(table.getByRole('columnheader')).toHaveText(['Category name', 'Active', 'Allow project breakdown']);
    const categoryId = await table.locator('[data-workload-category]', { has: page.locator('input[value="Maintenance"]') }).getAttribute('data-workload-category');
    const row = table.locator(`[data-workload-category="${categoryId}"]`);
    const toast = page.locator('#toast-slot .workload-category-toast');
    let navigations = 0;
    page.on('framenavigated', frame => { if (frame === page.mainFrame()) navigations++; });
    await row.getByLabel('Category name', { exact: true }).fill('Operations');
    await row.getByLabel('Category name', { exact: true }).press('Tab');
    await expect(row).toHaveAttribute('data-name', 'Operations');
    await expect(toast).toBeVisible();
    await expect(toast).toContainText('Operations');
    await expect(toast).toContainText('Category saved.');
    await expect(toast).toHaveClass(/\bsuccess\b/);
    await expect(toast).toHaveAttribute('role', 'status');
    await expect(row.getByRole('status')).toHaveCount(0);
    await toast.getByRole('button', { name: 'Dismiss' }).click();
    await expect(toast).toHaveCount(0);
    await row.getByLabel('Active', { exact: true }).uncheck();
    await expect(row).toHaveAttribute('data-active', 'false');
    await expect(toast).toBeVisible();
    await row.getByLabel('Allow project breakdown', { exact: true }).check();
    await expect(row).toHaveAttribute('data-supports-projects', 'true');
    await expect(toast).toHaveCount(1);
    await toast.getByRole('button', { name: 'Dismiss' }).click();
    await expect(toast).toHaveCount(0);
    await row.getByLabel('Category name', { exact: true }).fill('Project work');
    await row.getByLabel('Category name', { exact: true }).press('Tab');
    await expect(row.locator('td').first().getByRole('alert')).toContainText('already exists');
    await expect(toast).toHaveCount(0);
    await expect(row).toHaveAttribute('data-name', 'Operations');
    await expect(row.getByLabel('Category name', { exact: true })).toHaveValue('Project work');
    await row.getByLabel('Category name', { exact: true }).fill('Operations');
    await row.getByLabel('Category name', { exact: true }).press('Tab');
    await expect(toast).toBeVisible();
    await expect(toast).toContainText('Category saved.');
    await expect(row.getByRole('alert')).toHaveCount(0);
    expect(navigations).toBe(0);
    await page.reload();
    await expect(row.getByLabel('Category name', { exact: true })).toHaveValue('Operations');
    await expect(row.getByLabel('Active', { exact: true })).not.toBeChecked();
    await expect(row.getByLabel('Allow project breakdown', { exact: true })).toBeChecked();
    await expect(table.getByRole('button', { name: 'Save category' })).toHaveCount(0);
  });
  test('workload rejects direct exempt submissions and foreign category/project references', async ({ appPage: page }) => {
    await enableWorkload(page);
    expect(await postForm(page, '/workload/save/', {})).toBe(403);
    await signInAs(page, 'member1');
    await page.goto('/workload/');
    const fields = await page.locator('#workload-form').evaluate(form => Object.fromEntries(new FormData(form)));
    const maintenance = await page.getByLabel('Maintenance percentage', { exact: true }).getAttribute('name');
    fields[maintenance] = '100';
    const responseText = await page.evaluate(async fields => {
      const response = await fetch('/workload/save/', { method: 'POST', body: new URLSearchParams({ ...fields, project_999999_999999: '10' }) });
      return response.text();
    }, fields);
    expect(responseText).toContain('unavailable in this workspace');
    await page.reload();
    await expect(page.locator('[data-workload-history]')).toHaveCount(0);
    expect(await postForm(page, '/workspaces/workload/', { workload_enabled: 'on' })).toBe(403);
    await submitWorkloadExample(page);
    await page.getByLabel('Maintenance percentage', { exact: true }).fill('40');
    await page.getByLabel('Project work percentage', { exact: true }).fill('50');
    await page.getByRole('button', { name: 'Save estimate', exact: true }).click();
    await expect(page.locator('[data-workload-history]').first().locator('span[title^="Maintenance:"]')).toHaveAttribute('title', 'Maintenance: 40%');
    await expect(page.locator('[data-workload-history]')).toHaveCount(2);
    await expect(page.locator('[data-workload-history]').last().locator('span[title^="Maintenance:"]')).toHaveAttribute('title', 'Maintenance: 30%');
    await page.goto('/');
    await signInAs(page, 'multi1');
    await page.goto('/workload/');
    await expect(page.getByLabel('Maintenance percentage', { exact: true })).toHaveValue('0');
    await expect(page.locator('[data-workload-history]')).toHaveCount(0);
  });

  test('workload retains snapshots through category archival and disabling, and filters coverage', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'member1');
    await submitWorkloadExample(page);
    await page.goto('/');
    await signInAs(page, 'demo');
    await page.goto('/workload/overview/');
    await page.getByLabel('Team', { exact: true }).selectOption({ label: 'Backend' });
    await page.getByRole('button', { name: 'Filter', exact: true }).click();
    await expect(page.locator('#workload-coverage')).toHaveText('1 of 1 participating members reported.');
    await page.getByLabel('Team', { exact: true }).selectOption({ label: 'Design' });
    await page.getByRole('button', { name: 'Filter', exact: true }).click();
    await expect(page.locator('#workload-coverage')).toHaveText('0 of 0 participating members reported.');
    await page.goto('/workspaces/workload/');
    const maintenanceId = await page.locator('[data-workload-category]', { has: page.locator('input[value="Maintenance"]') }).getAttribute('data-workload-category');
    const maintenance = page.locator(`[data-workload-category="${maintenanceId}"]`);
    await maintenance.getByLabel('Category name', { exact: true }).fill('Operations');
    await maintenance.getByLabel('Category name', { exact: true }).press('Tab');
    await expect(maintenance).toHaveAttribute('data-name', 'Operations');
    await maintenance.getByLabel('Active', { exact: true }).uncheck();
    await expect(maintenance).toHaveAttribute('data-active', 'false');
    const add = page.locator('#workload-add-category');
    await add.getByLabel('New category', { exact: true }).fill('Support');
    await add.getByRole('button', { name: 'Add category' }).click();
    await expect(page.locator('[data-workload-category]', { has: page.locator('input[value="Support"]') })).toHaveAttribute('data-active', 'true');
    await page.goto('/');
    await signInAs(page, 'member1');
    await page.goto('/workload/');
    await expect(page.getByLabel('Maintenance percentage', { exact: true })).toHaveCount(0);
    await expect(page.getByLabel('Support percentage', { exact: true })).toHaveValue('0');
    const latestMaintenance = page.locator('[data-workload-history]').first().locator('span[title^="Maintenance:"]');
    await expect(latestMaintenance).toHaveAttribute('title', 'Maintenance: 30%');
    await page.getByRole('button', { name: 'Still accurate', exact: true }).click();
    await expect(page.locator('#workload-status')).toContainText('Review date refreshed');
    await expect(latestMaintenance).toHaveAttribute('title', 'Maintenance: 30%');
    await page.goto('/');
    await signInAs(page, 'demo');
    await page.goto('/workspaces/workload/');
    await page.getByLabel('Enable workload reporting', { exact: true }).uncheck();
    await expect(page.locator('[data-workload-setting="workload_enabled"]')).toHaveAttribute('data-enabled', 'false');
    await page.goto('/workload/overview/');
    await expect(page.locator('[data-workload-user="member1"] span[title^="Maintenance:"]')).toHaveAttribute('title', 'Maintenance: 30%');
    await expect(page.locator('#workload-coverage')).toHaveText('0 of 0 participating members reported.');
    await page.goto('/');
    await signInAs(page, 'member1');
    expect(await postForm(page, '/workload/save/', { action: 'review' })).toBe(403);
  });

  test('workload history stays in the source workspace when a project moves or is deleted', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'member1');
    await submitWorkloadExample(page);
    await page.goto('/');
    await signInAs(page, 'demo');
    await createWorkspace(page, 'Workload destination');
    await enableWorkload(page);
    const destinationId = await page.locator('#workspace-menu form', { has: page.locator('.workspace-item', { hasText: 'Workload destination' }) }).getAttribute('action').then(action => action.match(/\d+/)[0]);
    await page.locator('.ws-chevron-btn').click();
    await page.locator('#workspace-menu .workspace-item', { hasText: "demo's workspace" }).click();
    await expect(page.locator('#workspace-name')).toHaveText("demo's workspace");
    const projectId = await page.locator('.project-group', { has: page.locator('.left-cell.proj', { hasText: 'API Migration' }) }).getAttribute('data-project-id');
    expect(await postForm(page, `/projects/${projectId}/move-workspace/`, { workspace_id: destinationId })).toBe(200);
    await page.goto('/workload/overview/');
    await expect(page.locator('[data-workload-user="member1"] span[title^="Project work:"]')).toHaveAttribute('title', /API Migration: 40%/);
    await page.locator('.ws-chevron-btn').click();
    await page.locator('#workspace-menu .workspace-item', { hasText: 'Workload destination' }).click();
    await expect(page.locator('#workspace-name')).toHaveText('Workload destination');
    await page.goto('/workload/overview/');
    await expect(page.locator('main')).not.toContainText('API Migration: 40%');
    expect(await postForm(page, `/projects/${projectId}/delete/`, {})).toBe(200);
    await page.goto('/');
    await page.locator('.ws-chevron-btn').click();
    await page.locator('#workspace-menu .workspace-item', { hasText: "demo's workspace" }).click();
    await expect(page.locator('#workspace-name')).toHaveText("demo's workspace");
    await signInAs(page, 'member1');
    await page.goto('/workload/');
    const latestProject = page.locator('[data-workload-history]').first().locator('span[title^="Project work:"]');
    await expect(latestProject).toHaveAttribute('title', /API Migration: 40%/);
    await page.getByRole('button', { name: 'Still accurate', exact: true }).click();
    await expect(page.locator('#workload-status')).toContainText('Review date refreshed');
    await expect(latestProject).toHaveAttribute('title', /API Migration: 40%/);
  });
  test('workload rejects malformed percentages without a server error or a new snapshot', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'member1');
    await page.goto('/workload/');
    const fields = await page.locator('#workload-form').evaluate(form => Object.fromEntries(new FormData(form)));
    const field = await page.getByLabel('Maintenance percentage', { exact: true }).getAttribute('name');
    for (const value of ['101', '-1', '0.5', '1'.repeat(4500)]) {
      const response = await page.evaluate(async fields => {
        const r = await fetch('/workload/save/', { method: 'POST', body: new URLSearchParams(fields) });
        return { status: r.status, text: await r.text() };
      }, { ...fields, [field]: value });
      expect(response.status).toBe(200);
      expect(response.text).toContain('Percentages must be whole numbers');
    }
    await page.reload();
    await expect(page.locator('[data-workload-history]')).toHaveCount(0);
  });

  test('workload project picker defaults to assigned projects and keeps saved allocations visible', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'member1');
    await page.goto('/workload/');
    await page.getByText('Optional project breakdown', { exact: true }).click();
    const body = page.locator('.workload-projects');
    const onboarding = body.getByRole('button', { name: 'Add Onboarding revamp', exact: true });
    await expect(body.getByRole('button', { name: 'Add API Migration', exact: true })).toBeVisible();
    await expect(body.getByRole('button', { name: 'Add Infra hardening', exact: true })).toBeVisible();
    await expect(onboarding).toBeHidden();
    const showAll = body.getByLabel('Show all projects', { exact: true });
    await expect(showAll).not.toBeChecked();
    await showAll.check();
    await onboarding.click();
    const allocation = page.getByLabel('Project work: Onboarding revamp percentage', { exact: true });
    await allocation.fill('20');
    await showAll.uncheck();
    await expect(allocation).toBeVisible();
    await page.getByLabel('Maintenance percentage', { exact: true }).fill('30');
    await page.getByLabel('Project work percentage', { exact: true }).fill('60');
    await page.getByLabel('Meetings percentage', { exact: true }).fill('10');
    await page.getByRole('button', { name: 'Save estimate', exact: true }).click();
    await expect(page.locator('#workload-status')).toContainText('Estimate saved');
    await page.reload();
    await expect(showAll).not.toBeChecked();
    await expect(allocation).toBeVisible();
    await expect(allocation).toHaveValue('20');
    await body.getByRole('button', { name: 'Remove Onboarding revamp', exact: true }).click();
    await expect(allocation).toBeHidden();
    await expect(onboarding).toBeHidden();
    await expect(showAll).toBeFocused();
    await showAll.check();
    await expect(onboarding).toBeVisible();
  });

  test('workload check-in with no assignments defaults to an empty project picker with an all-projects option', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'ideaeditor', { keepCheckin: true });
    const dialog = page.locator('#workload-checkin-dialog');
    await expect(dialog).toBeVisible();
    await dialog.getByText('Optional project breakdown', { exact: true }).click();
    const body = dialog.locator('.workload-projects');
    await expect(body.locator('[data-workload-project-add]:visible')).toHaveCount(0);
    await expect(body.getByText('No active projects assigned.', { exact: true })).toBeVisible();
    const showAll = body.getByLabel('Show all projects', { exact: true });
    await expect(showAll).not.toBeChecked();
    await showAll.check();
    await expect(body.locator('[data-workload-project-add]:visible')).toHaveCount(3);
    await body.getByRole('button', { name: 'Add API Migration', exact: true }).click();
    await showAll.uncheck();
    await expect(dialog.getByLabel('Project work: API Migration percentage', { exact: true })).toBeVisible();
    await expect(body.locator('[data-workload-project-add]:visible')).toHaveCount(0);
    await expect(dialog.getByRole('button', { name: 'Submit estimate', exact: true })).toBeDisabled();
  });

  test('workload guidance includes explicit project responsibility but excludes completed projects', async ({ appPage: page }) => {
    await enableWorkload(page);
    await page.goto('/workspaces/settings/people/');
    const alex = page.locator('.person-row', { has: page.locator('input[value="Alex Chen"]') });
    const personId = (await alex.getAttribute('id')).replace('person-row-', '');
    await alex.getByText('Workload', { exact: true }).click();
    await alex.getByLabel('Workload participation', { exact: true }).selectOption('included');
    await expect(alex.locator('select[name=participation] option[value=included]')).toHaveAttribute('selected', '');
    await page.goto('/');
    const onboardingId = await page.locator('.project-group', { has: page.locator('.left-cell.proj', { hasText: 'Onboarding revamp' }) }).getAttribute('data-project-id');
    const infraId = await page.locator('.project-group', { has: page.locator('.left-cell.proj', { hasText: 'Infra hardening' }) }).getAttribute('data-project-id');
    expect(await postForm(page, `/projects/${onboardingId}/update/`, { responsible_person_ids: personId })).toBe(200);
    expect(await postForm(page, `/projects/${infraId}/set-completed/`, {})).toBe(200);
    await signInAs(page, 'member1');
    await page.goto('/workload/');
    await expect(page.locator('#workload-guidance')).toContainText('API Migration');
    await expect(page.locator('#workload-guidance')).toContainText('Onboarding revamp');
    await expect(page.locator('#workload-guidance')).not.toContainText('Infra hardening');
    await expect(page.getByLabel('Project work: Infra hardening percentage', { exact: true })).toHaveCount(0);
    await page.getByText('Optional project breakdown', { exact: true }).click();
    await expect(page.locator('.workload-projects').getByRole('button', { name: 'Add Onboarding revamp', exact: true })).toBeVisible();
    await page.locator('.workload-projects').getByLabel('Show all projects', { exact: true }).check();
    await expect(page.getByRole('button', { name: 'Add Infra hardening', exact: true })).toHaveCount(0);
  });

  test('workload configuration is workspace scoped and PMs are exempt by default', async ({ appPage: page }) => {
    await expect(page.getByRole('link', { name: 'My workload', exact: true })).toHaveCount(0);
    await enableWorkload(page);
    await expect(page.getByRole('link', { name: 'My workload', exact: true })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Workload overview', exact: true })).toBeVisible();
    expect((await page.goto('/workload/')).status()).toBe(403);
    await page.goto('/workspaces/workload/');
    const categoryId = await page.locator('[data-workload-category]').first().getAttribute('data-workload-category');
    const member = page.locator('[data-workload-member="member1"]');
    await member.getByRole('radio', { name: 'Exempt', exact: true }).check();
    await expect(member).toHaveAttribute('data-participation', 'exempt');
    await signInAs(page, 'member1');
    expect(await postForm(page, `/workspaces/workload/categories/${categoryId}/`, { name: 'Unauthorized change' })).toBe(403);
    expect(await postForm(page, '/workspaces/workload/categories/', { name: 'Unauthorized category' })).toBe(403);
    expect((await page.goto('/workload/')).status()).toBe(403);
    expect((await page.goto('/workspaces/workload/')).status()).toBe(403);
    expect((await page.goto('/workload/overview/')).status()).toBe(403);
    await page.goto('/');
    await signInAs(page, 'pm2');
    await page.goto('/workspaces/workload/');
    await expect(page.getByLabel('Enable workload reporting', { exact: true })).not.toBeChecked();
    await expect(page.locator('[data-workload-category]')).toHaveCount(0);
    expect(await postForm(page, `/workspaces/workload/categories/${categoryId}/`, { name: 'Foreign change' })).toBe(404);
  });

  test('workload percentages validate, persist and optionally break down projects without double counting', async ({ appPage: page }) => {
    await enableWorkload(page);
    await signInAs(page, 'member1');
    await page.getByRole('link', { name: 'My Profile', exact: true }).click();
    await page.getByRole('link', { name: 'My workload', exact: true }).click();
    await expect(page.locator('#workload-guidance')).toContainText('API Migration');
    await expect(page.locator('#workload-guidance')).toContainText('Infra hardening');
    await expect(page.locator('#workload-guidance')).not.toContainText('Onboarding revamp');
    await page.getByLabel('Maintenance percentage', { exact: true }).fill('30');
    await page.getByLabel('Project work percentage', { exact: true }).fill('60');
    await page.getByLabel('Meetings percentage', { exact: true }).fill('5');
    await expect(page.getByRole('button', { name: 'Save estimate', exact: true })).toBeDisabled();
    await expect(page.locator('[data-workload-feedback]')).toHaveText('5% left to allocate');
    await page.getByLabel('Meetings percentage', { exact: true }).fill('10');
    await page.getByText('Optional project breakdown', { exact: true }).click();
    await page.locator('.workload-projects').getByRole('button', { name: 'Add API Migration', exact: true }).click();
    await page.getByLabel('Project work: API Migration percentage', { exact: true }).fill('65');
    await expect(page.getByRole('button', { name: 'Save estimate', exact: true })).toBeDisabled();
    await expect(page.locator('[data-workload-project-error]')).toContainText('exceed');
    await page.getByLabel('Project work: API Migration percentage', { exact: true }).fill('40');
    await page.locator('.workload-projects').getByLabel('Show all projects', { exact: true }).check();
    await page.locator('.workload-projects').getByRole('button', { name: 'Add Onboarding revamp', exact: true }).click();
    await page.getByLabel('Project work: Onboarding revamp percentage', { exact: true }).fill('15');
    await page.getByRole('button', { name: 'Save estimate', exact: true }).click();
    await expect(page.locator('#workload-status')).toContainText('Estimate saved');
    await expect(page.locator('[data-workload-history]').first().locator('span[title^="Project work:"]')).toHaveAttribute('title', /Unspecified project work: 5%/);
    await page.reload();
    await expect(page.getByLabel('Maintenance percentage', { exact: true })).toHaveValue('30');
    await page.getByRole('button', { name: 'Still accurate', exact: true }).click();
    await expect(page.locator('#workload-status')).toContainText('Review date refreshed');
    await expect(page.locator('[data-workload-history]')).toHaveCount(2);
    await page.goto('/');
    await signInAs(page, 'demo');
    await page.goto('/workload/overview/');
    await expect(page.locator('#workload-coverage')).toHaveText('1 of 3 participating members reported.');
    await expect(page.locator('#workload-averages')).toContainText('Maintenance: 30%');
    await expect(page.locator('[data-workload-user="member1"] span[title^="Project work:"]')).toHaveAttribute('title', /Unspecified project work: 5%/);
    await expect(page.locator('[data-workload-user="ideaeditor"]')).toContainText('Not reported');
    await expect(page.locator('[data-workload-user="demo"]')).toContainText('Exempt');
  });
});

test.describe('self-service profile', () => {
  test('profile omits the public roadmap link even when the roadmap is enabled', async ({ appPage: page }) => {
    const roadmapUrl = await enableRoadmap(page);
    await page.goto('/profile/');
    await expect(page.getByRole('link', { name: 'Open public roadmap', exact: true })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Change password', exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'DE', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Mein Profil', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Öffentliche Roadmap öffnen', exact: true })).toHaveCount(0);
    expect((await page.request.get(roadmapUrl)).status()).toBe(200);
  });

  test('profile edits personal fields and a clearly named Teams email address', async ({ appPage: page }) => {
    const link = page.locator('.sidebar-user .user-name');
    await expect(link).toHaveAttribute('href', '/profile/');
    await link.click();
    await expect(page.getByRole('heading', { name: 'My profile', exact: true })).toBeVisible();
    await expect(page.getByLabel('Username', { exact: true })).toHaveAttribute('readonly', '');
    await page.getByLabel('First name', { exact: true }).fill('Demo');
    await page.getByLabel('Last name', { exact: true }).fill('User');
    await page.getByLabel('Email address', { exact: true }).fill('contact@example.com');
    await page.getByLabel('Teams email address', { exact: true }).fill('DEMO@teams.example.com');
    await page.getByRole('button', { name: 'Save profile', exact: true }).click();
    await expect(page.getByRole('status')).toContainText('Profile saved.');
    await page.reload();
    await expect(page.getByLabel('First name', { exact: true })).toHaveValue('Demo');
    await expect(page.getByLabel('Last name', { exact: true })).toHaveValue('User');
    await expect(page.getByLabel('Email address', { exact: true })).toHaveValue('contact@example.com');
    await expect(page.getByLabel('Teams email address', { exact: true })).toHaveValue('demo@teams.example.com');
    const workspace = await page.locator('#profile-form input[name=workspace_id]').inputValue();
    // Browser validation bypass: invalid Teams address must not partially save account fields.
    expect(await postForm(page, '/profile/', {
      first_name: 'Should not persist', email: 'contact@example.com', teams_upn: 'not-an-address', workspace_id: workspace,
    })).toBe(200);
    await page.reload();
    await expect(page.getByLabel('First name', { exact: true })).toHaveValue('Demo');
    await expect(page.getByLabel('Teams email address', { exact: true })).toHaveValue('demo@teams.example.com');
    // Clearing optional names belongs to profile persistence coverage, not
    // four repeated profile-edit cycles in the Teams actor-formatting test.
    await page.getByLabel('First name', { exact: true }).fill('');
    await page.getByLabel('Last name', { exact: true }).fill('');
    await page.getByLabel('Teams email address', { exact: true }).fill('');
    await page.getByRole('button', { name: 'Save profile', exact: true }).click();
    await page.reload();
    await expect(page.getByLabel('First name', { exact: true })).toHaveValue('');
    await expect(page.getByLabel('Last name', { exact: true })).toHaveValue('');
    await expect(page.getByLabel('Teams email address', { exact: true })).toHaveValue('');
    await page.goto('/workspaces/settings/teams/');
    await expect(page.getByLabel('Teams email address', { exact: true })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Set up new webhook', exact: true })).toBeVisible();
    await expect(page.getByLabel('Microsoft Teams webhook URL')).not.toBeVisible();
  });

  test('profile remains self-service for members without exposing PM Teams settings', async ({ page, request, browser }) => {
    await reset(request);
    const anonymous = await request.get('/profile/', { maxRedirects: 0 });
    expect(anonymous.status()).toBe(302);
    expect(anonymous.headers().location).toContain('/accounts/login/');
    await page.goto('/accounts/login/');
    await page.locator('input[name=username]').fill('member1');
    await page.locator('input[name=password]').fill('member1');
    await page.locator('button[type=submit]').click();
    await page.waitForURL('/');
    await expect(page.getByRole('link', { name: 'Teams notifications', exact: true })).toHaveCount(0);
    await page.locator('.sidebar-user .user-name').click();
    const workspace = await page.locator('#profile-form input[name=workspace_id]').inputValue();
    expect(await postForm(page, '/profile/', {
      first_name: 'Member', last_name: 'Updated', email: 'member@example.com', teams_upn: 'member@teams.example.com', workspace_id: workspace,
      username: 'demo', user_id: '1', is_staff: 'true', is_superuser: 'true', role: 'pm',
    })).toBe(200);
    await page.reload();
    await expect(page.getByLabel('Username', { exact: true })).toHaveValue('member1');
    await expect(page.getByLabel('First name', { exact: true })).toHaveValue('Member');
    await expect(page.getByLabel('Teams email address', { exact: true })).toHaveValue('member@teams.example.com');
    for (const action of ['workspace', 'webhook', 'disconnect', 'public_subscribers']) {
      expect(await postForm(page, '/workspaces/settings/teams/', { action, teams_webhook_url: 'https://example.com' })).toBe(403);
    }
    const denied = await page.goto('/workspaces/settings/teams/');
    expect(denied.status()).toBe(403);
    const otherContext = await browser.newContext();
    try {
      const other = await otherContext.newPage();
      await login(other);
      await other.goto('/profile/');
      await expect(other.getByLabel('First name', { exact: true })).toHaveValue('');
      await expect(other.getByLabel('Teams email address', { exact: true })).toHaveValue('');
    } finally { await otherContext.close(); }
  });

  test('profile Teams email stays workspace-specific and rejects stale workspace submissions', async ({ appPage: page }) => {
    await saveTeamsIdentity(page, 'original@example.com');
    const sourceWorkspace = await page.locator('#profile-form input[name=workspace_id]').inputValue();
    await createWorkspace(page, 'Another workspace');
    await page.goto('/profile/');
    await expect(page.getByLabel('Teams email address', { exact: true })).toHaveValue('');
    expect(await postForm(page, '/profile/', { workspace_id: sourceWorkspace, teams_upn: 'wrong@example.com', first_name: 'Stale' })).toBe(200);
    await page.reload();
    await expect(page.getByLabel('Teams email address', { exact: true })).toHaveValue('');
    await expect(page.getByLabel('First name', { exact: true })).toHaveValue('');
    await saveTeamsIdentity(page, 'other@example.com');
    await page.locator('.ws-chevron-btn').click();
    await page.locator('#workspace-menu .workspace-item', { hasText: "demo's workspace" }).click();
    await page.waitForURL('/');
    await page.goto('/profile/');
    await expect(page.getByLabel('Teams email address', { exact: true })).toHaveValue('original@example.com');
  });

  test('profile password changes verify the old password and preserve the current session', async ({ appPage: page }) => {
    await page.goto('/profile/');
    await expect(page.getByRole('link', { name: 'Change password', exact: true })).toBeVisible();
    await page.getByRole('link', { name: 'Change password', exact: true }).click();
    const password = 'N4no-Updated-Passphrase!2026';
    await page.locator('input[name=old_password]').fill('wrong');
    await page.locator('input[name=new_password1]').fill(password);
    await page.locator('input[name=new_password2]').fill(password);
    await page.getByRole('button', { name: 'Change password', exact: true }).click();
    await expect(page.locator('#password-form .errorlist')).toContainText('Your old password was entered incorrectly.');
    await page.locator('input[name=old_password]').fill('demo');
    await page.locator('input[name=new_password1]').fill('123');
    await page.locator('input[name=new_password2]').fill('123');
    await page.getByRole('button', { name: 'Change password', exact: true }).click();
    await expect(page.locator('#password-form .errorlist')).toContainText('This password is too short.');
    await page.locator('input[name=old_password]').fill('demo');
    await page.locator('input[name=new_password1]').fill(password);
    await page.locator('input[name=new_password2]').fill(password);
    await page.getByRole('button', { name: 'Change password', exact: true }).click();
    await page.waitForURL('/profile/');
    await expect(page.getByRole('status')).toContainText('Password changed.');
    await expect(page.getByLabel('Username', { exact: true })).toHaveValue('demo');
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.goto('/accounts/login/');
    await page.locator('input[name=username]').fill('demo');
    await page.locator('input[name=password]').fill('demo');
    await page.locator('button[type=submit]').click();
    await expect(page.locator('.login-card .error')).toBeVisible();
    await page.locator('input[name=username]').fill('demo');
    await page.locator('input[name=password]').fill(password);
    await page.locator('button[type=submit]').click();
    await page.waitForURL('/');
  });

  test('profile uses understandable German Teams email wording', async ({ appPage: page }) => {
    await page.goto('/profile/');
    await expect(page.getByRole('heading', { name: 'My profile', exact: true })).toBeVisible();
    await page.locator('.lang-btn', { hasText: 'DE' }).click();
    await expect(page.getByRole('heading', { name: 'Mein Profil', exact: true })).toBeVisible();
    await expect(page.getByLabel('Teams-E-Mail-Adresse', { exact: true })).toBeVisible();
    await expect(page.locator('#profile-form')).not.toContainText('UPN');
    await expect(page.locator('#profile-form')).toContainText('Verwende die E-Mail-Adresse, mit der du dich für diesen Arbeitsbereich bei Microsoft Teams anmeldest.');
    await expect(page.locator('body')).toContainText('Dein Name und deine Kontakt-E-Mail gelten für dein Konto');
    await expect(page.locator('body')).toContainText('Dein Benutzername für die Anmeldung kann hier nicht geändert werden.');
  });
});

test.describe('workspace Teams subscriptions', () => {
  test('Teams summaries debounce until 15 minutes after the last change and merge milestones', async ({ appPage: page }) => {
    const webhook = await startWebhookServer();
    try {
      await configureTeams(page, webhook.url);
      await page.goto('/');
      const milestone = page.locator('.milestone[data-title="v2 API beta"]');
      const id = await milestone.getAttribute('data-milestone-id');
      const projectId = await milestone.getAttribute('data-project-id');
      expect(await postForm(page, `/milestones/${id}/update/`, { title: 'First pending title' })).toBe(200);
      await deliverTeamsNotifications({ advance: false });
      expect(webhook.requests).toHaveLength(0);
      const first = JSON.parse(await notificationDB(`
b = NotificationBatch.objects.get(status='open')
assert (b.send_after - b.last_changed_at).total_seconds() == 900
print(json.dumps({'id': b.id, 'send_after': b.send_after.isoformat()}))`));
      // No-op saves do not restart the timer.
      expect(await postForm(page, `/milestones/${id}/update/`, { title: 'First pending title' })).toBe(200);
      await notificationDB(`assert NotificationBatch.objects.get(status='open').send_after.isoformat() == '${first.send_after}'`);
      // No maximum wait, even beyond normal delivery retention.
      await notificationDB("NotificationBatch.objects.update(created_at=timezone.now()-timedelta(days=45), send_after=timezone.now()-timedelta(seconds=1))");
      expect(await postForm(page, `/milestones/${id}/update/`, { title: 'Final pending title' })).toBe(200);
      await deliverTeamsNotifications({ advance: false });
      expect(webhook.requests).toHaveLength(0);
      await notificationDB(`
b = NotificationBatch.objects.get(status='open')
assert b.id == ${first.id}
assert b.send_after.isoformat() > '${first.send_after}'
assert (b.send_after - b.last_changed_at).total_seconds() == 900
assert TeamsDelivery.objects.count() == 0`);
      // A second milestone in the same project belongs to the same summary.
      expect(await postForm(page, `/projects/${projectId}/milestones/`, { date: '2027-02-01' })).toBe(200);
      await page.reload();
      const secondId = await page.locator('.milestone[data-title="New milestone"]').getAttribute('data-milestone-id');
      expect(await postForm(page, `/milestones/${secondId}/update/`, { title: 'Second milestone', description: 'Details' })).toBe(200);
      // Creation is disabled, but subsequent detail edits are enabled.
      expect(await postForm(page, `/milestones/${secondId}/update/`, { title: 'Second final title' })).toBe(200);
      await page.goto('/workspaces/settings/teams/');
      await expect(page.locator('#notification-batches')).toContainText('API Migration');
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(1);
      const text = JSON.stringify(webhook.requests[0].json);
      expect(text).toContain('Final pending title');
      expect(text).toContain('Second final title');
      expect(text).not.toContain('First pending title');
      await deliverTeamsNotifications({ advance: false });
      expect(webhook.requests).toHaveLength(1);
    } finally { await webhook.close(); }
  });

  for (const moveVia of ['editor', 'drag']) {
    test(`Teams pending move reason is prefilled and replaced via ${moveVia}`, async ({ appPage: page }) => {
      const webhook = await startWebhookServer();
      try {
        await configureTeams(page, webhook.url);
        await page.goto('/');
        const milestone = page.locator('.milestone[data-title="v2 API beta"]');
        const id = await milestone.getAttribute('data-milestone-id');
        const original = await milestone.getAttribute('data-date');
        const shift = days => {
          const date = new Date(`${original}T00:00:00Z`);
          date.setUTCDate(date.getUTCDate() + days);
          return date.toISOString().slice(0, 10);
        };
        expect(await postForm(page, `/milestones/${id}/move/`, { date: shift(2), reason: 'Initial reason' })).toBe(200);
        expect(await postForm(page, `/milestones/${id}/update/`, { description: 'Unrelated detail edit' })).toBe(200);
        await page.reload();
        const openMove = async () => {
          await milestone.scrollIntoViewIfNeeded();
          const box = await milestone.boundingBox();
          if (moveVia === 'editor') {
            await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
            const next = new Date(`${await milestone.getAttribute('data-date')}T00:00:00Z`);
            next.setUTCDate(next.getUTCDate() + 2);
            await page.locator('#milestone-popover input[name=date]').fill(next.toISOString().slice(0, 10));
            await page.locator('#milestone-popover button[type=submit]').click();
          } else {
            const ppd = Number(await page.locator('#grid-scroll').getAttribute('data-px-per-day'));
            await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
            await page.mouse.down();
            await page.mouse.move(box.x + box.width / 2 + 2 * ppd, box.y + box.height / 2, { steps: 8 });
            await page.mouse.up();
          }
          await expect(page.locator('#milestone-move-dialog')).toBeVisible();
        };
        await openMove();
        const dialog = page.locator('#milestone-move-dialog');
        await expect(dialog.locator('textarea[name=reason]')).toHaveValue('Initial reason');
        await dialog.locator('textarea[name=reason]').fill('Cancelled draft');
        await dialog.getByRole('button', { name: 'Keep original date', exact: true }).click();
        await expect(milestone).toHaveAttribute('data-date', shift(2));
        await openMove();
        await expect(dialog.locator('textarea[name=reason]')).toHaveValue('Initial reason');
        await dialog.locator('textarea[name=reason]').fill('Final reason');
        await dialog.getByRole('button', { name: 'Move milestone' }).click();
        await expect(milestone).toHaveAttribute('data-date', shift(4));
        await deliverTeamsNotifications({ advance: false });
        expect(webhook.requests).toHaveLength(0);
        await deliverTeamsNotifications();
        expect(webhook.requests).toHaveLength(1);
        const card = JSON.stringify(webhook.requests[0].json);
        expect(card).toContain('Final reason');
        expect(card).toContain('4 Tage später');
        expect(card).not.toContain('Initial reason');
        expect(card).not.toContain('Cancelled draft');
        // No reload: opening must recheck whether a worker froze the reason.
        await openMove();
        await expect(dialog.locator('textarea[name=reason]')).toHaveValue('');
      } finally { await webhook.close(); }
    });
  }

  test('Teams pending reason lookup is workspace and destination scoped', async ({ appPage: page, browser }) => {
    await configureTeams(page, 'http://127.0.0.1:54321/first');
    await page.goto('/');
    const milestone = page.locator('.milestone[data-title="v2 API beta"]');
    const id = await milestone.getAttribute('data-milestone-id');
    const date = new Date(`${await milestone.getAttribute('data-date')}T00:00:00Z`);
    date.setUTCDate(date.getUTCDate() + 2);
    expect(await postForm(page, `/milestones/${id}/move/`, { date: date.toISOString().slice(0, 10), reason: 'Private pending reason' })).toBe(200);
    const endpoint = `/milestones/${id}/pending-reason/`;
    const own = await page.request.get(endpoint);
    expect(await own.json()).toEqual({ reason: 'Private pending reason' });
    expect(own.headers()['cache-control']).toContain('no-store');
    const context = await browser.newContext();
    try {
      const other = await context.newPage();
      await other.goto('/accounts/login/');
      await other.locator('input[name=username]').fill('pm2');
      await other.locator('input[name=password]').fill('pm2');
      await other.locator('button[type=submit]').click();
      await other.waitForURL('/');
      const outside = await other.request.get(endpoint);
      expect(outside.status()).toBe(404);
      expect(await outside.json()).toEqual({ reason: '' });
    } finally { await context.close(); }
    await configureTeams(page, 'http://127.0.0.1:54321/second');
    expect(await (await page.request.get(endpoint)).json()).toEqual({ reason: '' });
  });

  test('Teams frozen deliveries stay immutable while subsequent moves form a new batch', async ({ appPage: page }) => {
    const webhook = await startWebhookServer([429, 200]);
    try {
      await configureTeams(page, webhook.url);
      await page.goto('/');
      const milestone = page.locator('.milestone[data-title="v2 API beta"]');
      const id = await milestone.getAttribute('data-milestone-id');
      const original = await milestone.getAttribute('data-date');
      const shift = days => {
        const date = new Date(`${original}T00:00:00Z`);
        date.setUTCDate(date.getUTCDate() + days);
        return date.toISOString().slice(0, 10);
      };
      expect(await postForm(page, `/milestones/${id}/move/`, { date: shift(2), reason: 'Frozen reason' })).toBe(200);
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(1);
      await notificationDB("TeamsDelivery.objects.filter(status='pending').update(available_at=timezone.now()+timedelta(hours=1))");
      expect(await postForm(page, `/milestones/${id}/move/`, { date: shift(4), reason: 'New batch reason' })).toBe(200);
      await notificationDB(`
assert NotificationBatch.objects.filter(status='open').count() == 1
c = NotificationChange.objects.get()
assert c.before['date'] == '${shift(2)}'
assert c.latest_move_reason == 'New batch reason'
assert 'Frozen reason' in json.dumps(TeamsDelivery.objects.get().payload)
assert 'New batch reason' not in json.dumps(TeamsDelivery.objects.get().payload)
TeamsDelivery.objects.filter(status='pending').update(available_at=timezone.now())`);
      await deliverTeamsNotifications({ advance: false });
      expect(webhook.requests).toHaveLength(2);
      expect(webhook.requests[1].json).toEqual(webhook.requests[0].json);
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(3);
      const last = JSON.stringify(webhook.requests[2].json);
      expect(last).toContain('New batch reason');
      expect(last).toContain('2 Tage später');
      expect(last).not.toContain('Frozen reason');
    } finally { await webhook.close(); }
  });

  test('Teams pending transfers preserve the original baseline and move into the target project summary', async ({ appPage: page }) => {
    const webhook = await startWebhookServer();
    try {
      await configureTeams(page, webhook.url, ['milestone.updated', 'milestone.project_changed']);
      await page.goto('/');
      const milestone = page.locator('.milestone[data-title="v2 API beta"]');
      const id = await milestone.getAttribute('data-milestone-id');
      const taskId = await milestone.getAttribute('data-task-id');
      const target = await page.locator('.left-cell.proj', { hasText: 'Onboarding revamp' }).getAttribute('data-project-id');
      expect(await postForm(page, `/milestones/${id}/update/`, { title: 'Renamed before transfer' })).toBe(200);
      expect(await postForm(page, `/tasks/${taskId}/update/`, { project_id: target })).toBe(200);
      await notificationDB(`
c = NotificationChange.objects.get()
assert c.before['title'] == 'v2 API beta'
assert c.before['project'] == 'API Migration'
assert c.after['project'] == 'Onboarding revamp'
assert c.batch.project_key == ${target}
assert NotificationBatch.objects.filter(status='open').count() == 1`);
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(1);
      const text = JSON.stringify(webhook.requests[0].json);
      expect(text).toContain('Projekt: API Migration → Onboarding revamp');
      expect(text).toContain('Bisheriger Titel: v2 API beta');
      expect(text).toContain('Renamed before transfer');
    } finally { await webhook.close(); }
  });

  test('Teams pending deletion summaries survive deleting the entire project', async ({ appPage: page }) => {
    const webhook = await startWebhookServer();
    try {
      await configureTeams(page, webhook.url, ['milestone.updated', 'milestone.deleted']);
      await page.goto('/');
      const milestone = page.locator('.milestone[data-title="v2 API beta"]');
      const projectId = await milestone.getAttribute('data-project-id');
      expect(await postForm(page, `/projects/${projectId}/delete/`, {})).toBe(200);
      await deliverTeamsNotifications({ advance: false });
      expect(webhook.requests).toHaveLength(0);
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(1);
      expect(webhook.requests[0].json.summary).toBe('API Migration · Meilenstein gelöscht · v2 API beta');
    } finally { await webhook.close(); }
  });

  test('Teams summaries discard reverted changes and milestones created then deleted', async ({ appPage: page }) => {
    const webhook = await startWebhookServer();
    try {
      await configureTeams(page, webhook.url, ['milestone.created', 'milestone.deleted', 'milestone.updated', 'milestone.moved']);
      await page.goto('/');
      const milestone = page.locator('.milestone[data-title="v2 API beta"]');
      const id = await milestone.getAttribute('data-milestone-id');
      const projectId = await milestone.getAttribute('data-project-id');
      const date = await milestone.getAttribute('data-date');
      expect(await postForm(page, `/milestones/${id}/update/`, { title: 'Temporary title', description: 'Temporary description' })).toBe(200);
      // Load original description from the baseline snapshot rather than seed assumptions.
      const before = JSON.parse(await notificationDB('print(json.dumps(NotificationChange.objects.get().before))'));
      expect(await postForm(page, `/milestones/${id}/update/`, { title: before.title, description: before.description })).toBe(200);
      const moved = new Date(`${date}T00:00:00Z`);
      moved.setUTCDate(moved.getUTCDate() + 2);
      expect(await postForm(page, `/milestones/${id}/move/`, { date: moved.toISOString().slice(0, 10), reason: 'Temporary reason' })).toBe(200);
      expect(await postForm(page, `/milestones/${id}/move/`, { date, reason: 'Reverted' })).toBe(200);
      await page.reload();
      const pendingReason = await page.request.get(`/milestones/${id}/pending-reason/`);
      expect(await pendingReason.json()).toEqual({ reason: '' });
      expect(await postForm(page, `/projects/${projectId}/milestones/`, { date })).toBe(200);
      await page.reload();
      const createdId = await page.locator('.milestone[data-title="New milestone"]').getAttribute('data-milestone-id');
      expect(await postForm(page, `/milestones/${createdId}/update/`, { title: 'Temporary creation' })).toBe(200);
      expect(await postForm(page, `/milestones/${createdId}/delete/`, {})).toBe(200);
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(0);
      await notificationDB("assert NotificationBatch.objects.filter(status='open').count() == 0\nassert TeamsDelivery.objects.count() == 0");
    } finally { await webhook.close(); }
  });
  test('anonymous followers remember a validated email for subsequent follows in the same roadmap', async ({ appPage: page, browser }) => {
    await page.goto('/workspaces/settings/teams/');
    await page.getByLabel('Allowed domains for public followers').fill('mycompany.com');
    await page.getByRole('button', { name: 'Save public follower settings', exact: true }).click();
    const roadmap = await enableRoadmap(page);
    const context = await browser.newContext();
    const otherContext = await browser.newContext();
    try {
      const visitor = await context.newPage();
      await visitor.goto(roadmap);
      const key = `nano-roadmap-email:${await visitor.locator('[data-roadmap]').getAttribute('data-roadmap-key')}`;
      const project = name => visitor.locator('[data-project-subscription]', { hasText: name });
      const dialog = visitor.getByRole('dialog', { name: 'Follow project', exact: true });
      await project('API Migration').getByRole('button', { name: 'Follow', exact: true }).click();
      await dialog.getByLabel('Teams email address', { exact: true }).fill('visitor@wrongcompany.com');
      await dialog.getByRole('button', { name: 'Follow', exact: true }).click();
      await expect(dialog.getByRole('alert')).toBeVisible();
      expect(await visitor.evaluate(key => localStorage.getItem(key), key)).toBeNull();
      await dialog.getByLabel('Teams email address', { exact: true }).fill('VISITOR@MYCOMPANY.COM');
      await dialog.getByRole('button', { name: 'Follow', exact: true }).click();
      await expect(project('API Migration').getByRole('button', { name: 'Subscribed', exact: true })).toBeVisible();
      await expect.poll(() => visitor.evaluate(key => localStorage.getItem(key), key)).toBe('visitor@mycompany.com');
      await visitor.reload();
      await project('Onboarding revamp').getByRole('button', { name: 'Follow', exact: true }).click();
      await expect(project('Onboarding revamp').getByRole('button', { name: 'Subscribed', exact: true })).toBeVisible();
      await expect(dialog).not.toBeVisible();
      const other = await otherContext.newPage();
      await other.goto(roadmap);
      expect(await other.content()).not.toContain('visitor@mycompany.com');
      expect(await other.evaluate(key => localStorage.getItem(key), key)).toBeNull();
      await visitor.getByRole('button', { name: 'Use another email address', exact: true }).click();
      expect(await visitor.evaluate(key => localStorage.getItem(key), key)).toBeNull();
      await project('Infra hardening').getByRole('button', { name: 'Follow', exact: true }).click();
      await expect(dialog).toBeVisible();
      await expect(dialog.getByLabel('Teams email address', { exact: true })).toHaveValue('');
      await dialog.getByLabel('Teams email address', { exact: true }).fill('another@mycompany.com');
      await dialog.getByRole('button', { name: 'Follow', exact: true }).click();
      await expect(project('Infra hardening').getByRole('button', { name: 'Subscribed', exact: true })).toBeVisible();
      await expect.poll(() => visitor.evaluate(key => localStorage.getItem(key), key)).toBe('another@mycompany.com');
    } finally { await context.close(); await otherContext.close(); }
  });

  test('cached anonymous email addresses are still checked against current domain restrictions', async ({ appPage: page, browser }) => {
    await page.goto('/workspaces/settings/teams/');
    await page.getByLabel('Allowed domains for public followers').fill('mycompany.com');
    await page.getByRole('button', { name: 'Save public follower settings', exact: true }).click();
    const roadmap = await enableRoadmap(page);
    const context = await browser.newContext();
    try {
      const visitor = await context.newPage();
      await visitor.goto(roadmap);
      const key = `nano-roadmap-email:${await visitor.locator('[data-roadmap]').getAttribute('data-roadmap-key')}`;
      await visitor.evaluate(key => localStorage.setItem(key, 'old@anothercompany.com'), key);
      await visitor.reload();
      const project = visitor.locator('[data-project-subscription]', { hasText: 'API Migration' });
      await project.getByRole('button', { name: 'Follow', exact: true }).click();
      const dialog = visitor.getByRole('dialog', { name: 'Follow project', exact: true });
      await expect(dialog.getByRole('alert')).toContainText('Use a Teams email address from an allowed domain.');
      expect(await visitor.evaluate(key => localStorage.getItem(key), key)).toBe('old@anothercompany.com');
      await dialog.getByLabel('Teams email address', { exact: true }).fill('new@mycompany.com');
      await dialog.getByRole('button', { name: 'Follow', exact: true }).click();
      await expect(project.getByRole('button', { name: 'Subscribed', exact: true })).toBeVisible();
      await expect.poll(() => visitor.evaluate(key => localStorage.getItem(key), key)).toBe('new@mycompany.com');
    } finally { await context.close(); }
  });

  test('roadmap follow controls sit beside each timeline project name', async ({ appPage: page }) => {
    const roadmap = await enableRoadmap(page);
    await page.goto(roadmap);
    await expect(page.locator('.roadmap-sidebar, #roadmap-project-filter')).toHaveCount(0);
    const card = page.locator('.roadmap-project-label [data-project-subscription]', { hasText: 'API Migration' });
    await expect(card.getByRole('heading', { name: 'API Migration', exact: true })).toBeVisible();
    await expect(card).not.toContainText('Move public API traffic to the new v2 platform.');
    const expectSameLine = async (control) => {
      await expect(card).toHaveCSS('display', 'flex');
      const nameBox = await card.getByRole('button', { name: 'API Migration', exact: true }).boundingBox();
      const controlBox = await control.boundingBox();
      expect(controlBox.x).toBeGreaterThanOrEqual(nameBox.x + nameBox.width);
      expect(controlBox.y).toBeCloseTo(nameBox.y, 0);
    };
    await expectSameLine(card.getByRole('button', { name: 'Follow', exact: true }));
    await card.getByRole('button', { name: 'Follow', exact: true }).click();
    const subscribed = card.getByRole('button', { name: 'Subscribed', exact: true });
    await expect(subscribed).toBeVisible();
    await expectSameLine(subscribed);
    await expect(card.getByRole('button', { name: 'Unfollow', exact: true })).not.toBeVisible();
    await subscribed.click();
    await expect(card.getByRole('button', { name: 'Unfollow', exact: true })).toBeVisible();
    await page.keyboard.press('Escape');
    await expect(card.getByRole('button', { name: 'Unfollow', exact: true })).not.toBeVisible();
    await expect(subscribed).toBeFocused();
    await subscribed.click();
    await page.getByRole('heading', { name: "demo's workspace Roadmap", exact: true }).click();
    await expect(card.getByRole('button', { name: 'Unfollow', exact: true })).not.toBeVisible();
    await subscribed.click();
    await card.getByRole('button', { name: 'Unfollow', exact: true }).click();
    await expect(card.getByRole('button', { name: 'Follow', exact: true })).toBeVisible();
  });

  test('anonymous subscriptions are browser-owned even after login', async ({ appPage: page, browser }) => {
    const context = await browser.newContext();
    const otherContext = await browser.newContext();
    const visitor = await context.newPage();
    const other = await otherContext.newPage();
    try {
      await page.goto('/workspaces/settings/teams/');
      await page.getByLabel('Allowed domains for public followers').fill('mycompany.com');
      await page.getByRole('button', { name: 'Save public follower settings', exact: true }).click();
      await expect(page.getByLabel('Allowed domains for public followers')).toHaveValue('mycompany.com');
      const roadmap = await enableRoadmap(page);
      await visitor.goto(roadmap);
      const project = visitor.locator('[data-project-subscription]', { hasText: 'API Migration' });
      const action = await project.getAttribute('action');
      await project.getByRole('button', { name: 'Follow', exact: true }).click();
      const dialog = visitor.getByRole('dialog', { name: 'Follow project', exact: true });
      await dialog.getByLabel('Teams email address', { exact: true }).fill('VISITOR@MYCOMPANY.COM');
      await dialog.getByRole('button', { name: 'Follow', exact: true }).click();
      await visitor.waitForURL(roadmap);
      await expect(project.getByRole('button', { name: 'Subscribed', exact: true })).toBeVisible();
      await visitor.reload();
      await expect(project.getByRole('button', { name: 'Subscribed', exact: true })).toBeVisible();
      expect(await postForm(visitor, action, { action: 'follow', teams_email: 'visitor@mycompany.com' })).toBe(200);
      await other.goto(roadmap);
      expect(await other.content()).not.toContain('visitor@mycompany.com');
      expect(await postForm(other, action, { action: 'unfollow', teams_email: 'visitor@mycompany.com' })).toBe(200);
      await visitor.goto(roadmap);
      await expect(project.getByRole('button', { name: 'Subscribed', exact: true })).toBeVisible();
      expect((await visitor.request.post(action, { form: { action: 'unfollow' } })).status()).toBe(403);
      // Logging in must not hide or strand the subscription owned by this browser.
      await login(visitor);
      await visitor.goto(roadmap);
      await expect(project.getByRole('button', { name: 'Subscribed', exact: true })).toBeVisible();
      await unfollowProject(project);
      await expect(project.getByRole('button', { name: 'Follow', exact: true })).toBeVisible();
    } finally { await context.close(); await otherContext.close(); }
  });

  test('anonymous following works by default and optional domains restrict new mentions', async ({ appPage: page, browser }) => {
    const webhook = await startWebhookServer();
    const context = await browser.newContext();
    const visitor = await context.newPage();
    try {
      const milestoneId = await page.locator('.milestone[data-title="v2 API beta"]').first().getAttribute('data-milestone-id');
      await configureTeams(page, webhook.url, ['milestone.updated']);
      const roadmap = await enableRoadmap(page);
      await page.goto(roadmap);
      const action = await page.locator('[data-project-subscription]', { hasText: 'API Migration' }).getAttribute('action');
      await visitor.goto(roadmap);
      await expect(visitor.getByRole('link', { name: 'Sign in to follow projects' })).toHaveCount(0);
      const project = visitor.locator('[data-project-subscription]', { hasText: 'API Migration' });
      await project.getByRole('button', { name: 'Follow', exact: true }).click();
      const dialog = visitor.getByRole('dialog', { name: 'Follow project', exact: true });
      await dialog.getByLabel('Teams email address', { exact: true }).fill('visitor@othercompany.com');
      await dialog.getByRole('button', { name: 'Follow', exact: true }).click();
      await expect(project.getByRole('button', { name: 'Subscribed', exact: true })).toBeVisible();
      expect(await postForm(page, `/milestones/${milestoneId}/update/`, { title: 'Unrestricted public follow' })).toBe(200);
      await deliverTeamsNotifications();
      expect(webhook.requests[0].json.attachments[0].content.msteams.entities.map(e => e.mentioned.id)).toEqual(['visitor@othercompany.com']);
      await page.goto('/workspaces/settings/teams/');
      for (const domain of ['*.mycompany.com', 'https://mycompany.com', '@mycompany.com']) {
        await page.getByLabel('Allowed domains for public followers').fill(domain);
        await page.getByRole('button', { name: 'Save public follower settings', exact: true }).click();
        await expect(page.locator('#teams-public-followers-form .errorlist')).toBeVisible();
      }
      await page.getByLabel('Allowed domains for public followers').fill('MYCOMPANY.COM, mycompany.com');
      await page.getByRole('button', { name: 'Save public follower settings', exact: true }).click();
      await expect(page.getByLabel('Allowed domains for public followers')).toHaveValue('mycompany.com');
      await visitor.goto(roadmap);
      for (const address of ['visitor@othercompany.com', 'visitor@evilmycompany.com', 'visitor@sub.mycompany.com', 'visitor@mycompany.com.evil.net']) {
        expect(await postForm(visitor, action, { action: 'follow', teams_email: address })).toBe(400);
      }
      expect(await postForm(page, `/milestones/${milestoneId}/update/`, { title: 'Restricted public follow' })).toBe(200);
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(2);
      expect(webhook.requests[1].json.attachments[0].content.msteams).toBeUndefined();
      await page.getByLabel('Allowed domains for public followers').fill('');
      await page.getByRole('button', { name: 'Save public follower settings', exact: true }).click();
      await expect(page.getByLabel('Allowed domains for public followers')).toHaveValue('');
      expect(await postForm(page, `/milestones/${milestoneId}/update/`, { title: 'Restriction removed' })).toBe(200);
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(3);
      expect(webhook.requests[2].json.attachments[0].content.msteams.entities.map(e => e.mentioned.id)).toEqual(['visitor@othercompany.com']);
      await visitor.goto(roadmap);
      await unfollowProject(project);
      await expect(project.getByRole('button', { name: 'Follow', exact: true })).toBeVisible();
    } finally { await context.close(); await webhook.close(); }
  });

  test('anonymous subscriptions stay scoped to the public token and never follow projects across workspaces', async ({ appPage: page, browser }) => {
    const context = await browser.newContext();
    const visitor = await context.newPage();
    try {
      const projectId = await page.locator('.left-cell.proj', { hasText: 'API Migration' }).getAttribute('data-project-id');
      await page.goto('/profile/');
      const sourceId = await page.locator('#profile-form input[name=workspace_id]').inputValue();
      await page.goto('/workspaces/settings/teams/');
      await page.getByLabel('Allowed domains for public followers').fill('mycompany.com');
      await page.getByRole('button', { name: 'Save public follower settings', exact: true }).click();
      const sourceRoadmap = await enableRoadmap(page);
      const sourceAction = `${sourceRoadmap}projects/${projectId}/follow/`;
      await visitor.goto(sourceRoadmap);
      expect(await postForm(visitor, sourceAction, { action: 'follow', teams_email: 'visitor@mycompany.com' })).toBe(200);
      expect(await postForm(page, '/workspaces/', { name: 'Another public channel' })).toBe(200);
      await page.goto('/profile/');
      const targetId = await page.locator('#profile-form input[name=workspace_id]').inputValue();
      await page.goto('/workspaces/settings/teams/');
      await page.getByLabel('Allowed domains for public followers').fill('mycompany.com');
      await page.getByRole('button', { name: 'Save public follower settings', exact: true }).click();
      const targetRoadmap = await enableRoadmap(page);
      expect(await postForm(visitor, `${targetRoadmap}projects/${projectId}/follow/`, { action: 'follow', teams_email: 'visitor@mycompany.com' })).toBe(404);
      expect(await postForm(page, `/workspaces/${sourceId}/switch/`, {})).toBe(200);
      expect(await postForm(page, `/projects/${projectId}/move-workspace/`, { workspace_id: targetId })).toBe(200);
      expect(await postForm(visitor, sourceAction, { action: 'follow', teams_email: 'visitor@mycompany.com' })).toBe(404);
      await visitor.goto(targetRoadmap);
      await expect(visitor.getByRole('button', { name: 'Follow', exact: true })).toBeVisible();
      await expect(visitor.getByRole('button', { name: 'Unfollow', exact: true })).toHaveCount(0);
      expect(await postForm(page, `/workspaces/${targetId}/switch/`, {})).toBe(200);
      expect(await postForm(page, '/workspaces/public-roadmap/', { action: 'disable' })).toBe(200);
      expect(await postForm(visitor, `${targetRoadmap}projects/${projectId}/follow/`, { action: 'follow', teams_email: 'visitor@mycompany.com' })).toBe(404);
    } finally { await context.close(); }
  });

  test('Teams webhook actions configure and replace connections independently of event settings', async ({ appPage: page }) => {
    const first = await startWebhookServer();
    const replacement = await startWebhookServer();
    try {
      const milestoneId = await page.locator('.milestone').first().getAttribute('data-milestone-id');
      await page.goto('/workspaces/settings/teams/');
      const setup = page.getByRole('button', { name: 'Set up new webhook', exact: true });
      await expect(setup).toBeVisible();
      await expect(page.getByLabel('Microsoft Teams webhook URL')).not.toBeVisible();
      await expect(page.locator('input[name=disconnect]')).toHaveCount(0);
      await expect(page.getByRole('button', { name: 'Disconnect webhook', exact: true })).toHaveCount(0);
      for (const input of await page.locator('input[name=teams_notify_events]').all()) {
        await input.setChecked((await input.getAttribute('value')) === 'milestone.updated');
      }
      await page.getByRole('button', { name: 'Save workspace notifications' }).click();
      const dialog = page.getByRole('dialog', { name: 'Set up new webhook', exact: true });
      await setup.click();
      await expect(dialog).toBeVisible();
      await dialog.getByLabel('Microsoft Teams webhook URL').fill(first.url);
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await expect(setup).toBeFocused();
      await setup.click();
      await expect(dialog.getByLabel('Microsoft Teams webhook URL')).toHaveValue('');
      await dialog.getByLabel('Microsoft Teams webhook URL').fill(first.url);
      await page.keyboard.press('Escape');
      await expect(dialog).not.toBeVisible();
      await setup.click();
      await expect(dialog.getByLabel('Microsoft Teams webhook URL')).toHaveValue('');
      await dialog.getByLabel('Microsoft Teams webhook URL').fill(first.url);
      await dialog.getByRole('button', { name: 'Save webhook', exact: true }).click();
      await expect(dialog).not.toBeVisible();
      await expect(page.locator('#teams-connection-status')).toHaveText('Webhook configured');
      await expect(page.getByLabel('Milestone details changed', { exact: true })).toBeChecked();
      await expect(page.getByLabel('Milestone date changed', { exact: true })).not.toBeChecked();
      expect(await page.content()).not.toContain(first.url);
      expect(await postForm(page, `/milestones/${milestoneId}/update/`, { title: 'First connection' })).toBe(200);
      await deliverTeamsNotifications();
      expect(first.requests).toHaveLength(1);
      await setup.click();
      await dialog.getByLabel('Microsoft Teams webhook URL').fill(replacement.url);
      await dialog.getByRole('button', { name: 'Save webhook', exact: true }).click();
      await expect(page.locator('#teams-connection-status')).toHaveText('Webhook configured');
      await expect(dialog).not.toBeVisible();
      expect(await postForm(page, `/milestones/${milestoneId}/update/`, { title: 'Replacement connection' })).toBe(200);
      await deliverTeamsNotifications();
      expect(first.requests).toHaveLength(1);
      expect(replacement.requests).toHaveLength(1);
      await page.getByRole('button', { name: 'Disconnect webhook', exact: true }).click();
      await expect(page.locator('#teams-connection-status')).toHaveText('No webhook configured');
      await expect(page.getByLabel('Milestone details changed', { exact: true })).toBeChecked();
      await expect(page.getByLabel('Milestone date changed', { exact: true })).not.toBeChecked();
      await expect(page.getByRole('button', { name: 'Disconnect webhook', exact: true })).toHaveCount(0);
    } finally { await first.close(); await replacement.close(); }
  });

  test('Teams webhook dialog keeps validation errors visible without changing the saved connection', async ({ appPage: page }) => {
    const webhook = await startWebhookServer();
    try {
      const milestoneId = await page.locator('.milestone').first().getAttribute('data-milestone-id');
      await configureTeams(page, webhook.url, ['milestone.updated']);
      await page.getByRole('button', { name: 'Set up new webhook', exact: true }).click();
      const dialog = page.getByRole('dialog', { name: 'Set up new webhook', exact: true });
      await dialog.locator('form').evaluate(form => { form.noValidate = true; });
      await dialog.getByRole('button', { name: 'Save webhook', exact: true }).click();
      await expect(dialog.locator('.errorlist')).toContainText('This field is required.');
      await expect(dialog).toBeVisible();
      await dialog.getByLabel('Microsoft Teams webhook URL').fill('https://example.com/?sig=invalid-secret');
      await dialog.getByRole('button', { name: 'Save webhook', exact: true }).click();
      await expect(dialog.locator('.errorlist')).toContainText('Use an HTTPS Microsoft Teams or Power Automate webhook URL.');
      await expect(dialog).toBeVisible();
      await expect(dialog.getByLabel('Microsoft Teams webhook URL')).toHaveValue('');
      expect(await page.content()).not.toContain('invalid-secret');
      await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
      await expect(page.locator('#teams-connection-status')).toHaveText('Webhook configured');
      // Event preferences cannot implicitly replace or disconnect the webhook.
      expect(await postForm(page, '/workspaces/settings/teams/', {
        action: 'workspace', teams_notify_events: 'milestone.updated',
        teams_webhook_url: 'https://example.com', disconnect: 'on',
      })).toBe(200);
      await page.goto('/workspaces/settings/teams/');
      await expect(page.getByLabel('Milestone details changed', { exact: true })).toBeChecked();
      expect(await postForm(page, `/milestones/${milestoneId}/update/`, { title: 'Original connection retained' })).toBe(200);
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(1);
    } finally { await webhook.close(); }
  });

  test('Teams webhook actions use clear German labels', async ({ appPage: page }) => {
    await page.goto('/workspaces/settings/teams/');
    await page.locator('.lang-btn', { hasText: 'DE' }).click();
    await page.getByRole('button', { name: 'Neuen Webhook einrichten', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Neuen Webhook einrichten', exact: true });
    await expect(dialog).toBeVisible();
    await dialog.getByLabel('Microsoft-Teams-Webhook-URL').fill('https://test.logic.azure.com/workflows/test?sig=test-secret');
    await dialog.getByRole('button', { name: 'Webhook speichern', exact: true }).click();
    await expect(dialog).not.toBeVisible();
    await expect(page.locator('#teams-connection-status')).toHaveText('Webhook eingerichtet');
    await page.getByRole('button', { name: 'Webhook trennen', exact: true }).click();
    await expect(page.locator('#teams-connection-status')).toHaveText('Kein Webhook eingerichtet');
    await expect(page.getByRole('button', { name: 'Neuen Webhook einrichten', exact: true })).toBeVisible();
  });

  test('Teams settings no longer import legacy project webhooks', async ({ appPage: page }) => {
    const projectId = await page.locator('.left-cell.proj', { hasText: 'API Migration' }).getAttribute('data-project-id');
    // Simulate an existing installation with a retained project-level secret.
    await promisify(execFile)('uv', ['run', 'python', '-c', `
import os, sqlite3, sys
with sqlite3.connect(os.environ['DJANGO_DB_PATH']) as connection:
    connection.execute('UPDATE data_project SET teams_webhook_url = ? WHERE id = ?',
                       ('https://legacy.logic.azure.com/workflows/test?sig=legacy-test-secret', sys.argv[1]))
`, projectId], { cwd: path.resolve(__dirname, '../..'), env: djangoEnv() });
    await page.goto('/workspaces/settings/teams/');
    expect(await postForm(page, '/workspaces/settings/teams/', { action: 'workspace', legacy_project: projectId })).toBe(200);
    await page.reload();
    await expect(page.locator('#teams-connection-status')).toHaveText('No webhook configured');
    await expect(page.locator('[name=legacy_project]')).toHaveCount(0);
    await expect(page.getByText('Legacy project webhooks are no longer used.', { exact: false })).toHaveCount(0);
    await configureTeams(page, 'https://workspace.logic.azure.com/workflows/test?sig=workspace-test-secret');
    await expect(page.locator('#teams-connection-status')).toHaveText('Webhook configured');
  });

  test('workspace Teams webhook mentions roadmap followers for direct and task-driven changes', async ({ appPage: page, browser }) => {
    const webhook = await startWebhookServer();
    const visitorContext = await browser.newContext();
    try {
      await configureTeams(page, webhook.url);
      await saveTeamsIdentity(page, 'demo@example.com');
      const roadmap = await enableRoadmap(page);
      await page.goto('/');
      const milestone = page.locator('.milestone[data-title="v2 API beta"]').first();
      const milestoneId = await milestone.getAttribute('data-milestone-id');
      const taskId = await milestone.getAttribute('data-task-id');
      await page.goto(roadmap);
      const follow = page.locator('[data-project-subscription]', { hasText: 'API Migration' });
      await follow.getByRole('button', { name: 'Follow', exact: true }).click();
      await expect(follow.getByRole('button', { name: 'Subscribed', exact: true })).toBeVisible();
      await page.reload();
      await expect(follow.getByRole('button', { name: 'Subscribed', exact: true })).toBeVisible();
      await page.goto('/');
      expect(await postForm(page, `/milestones/${milestoneId}/update/`, { title: 'Subscribed milestone' })).toBe(200);
      expect(webhook.requests).toHaveLength(0); // Delivery never blocks the browser request.
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(1);
      const card = webhook.requests[0].json.attachments[0].content;
      expect(card.msteams.entities).toEqual([{
        type: 'mention', text: '<at>demo@example.com</at>',
        mentioned: { id: 'demo@example.com', name: 'demo@example.com' },
      }]);
      expect(card.body.at(-1)).toMatchObject({
        text: 'demo · <at>demo@example.com</at>', size: 'Small', wrap: true,
      });
      // The next delivery has both an authenticated and anonymous subscription
      // for the same address. It must still contain exactly one mention.
      const visitor = await visitorContext.newPage();
      await visitor.goto(roadmap);
      const anonymousFollow = visitor.locator('[data-project-subscription]', { hasText: 'API Migration' });
      await anonymousFollow.getByRole('button', { name: 'Follow', exact: true }).click();
      const dialog = visitor.getByRole('dialog', { name: 'Follow project', exact: true });
      await dialog.getByLabel('Teams email address', { exact: true }).fill('demo@example.com');
      await dialog.getByRole('button', { name: 'Follow', exact: true }).click();
      await expect(anonymousFollow.getByRole('button', { name: 'Subscribed', exact: true })).toBeVisible();
      await page.reload();
      const oldDate = await page.locator(`#ms-${milestoneId}`).getAttribute('data-date');
      const nextDate = new Date(`${oldDate}T00:00:00Z`);
      nextDate.setUTCDate(nextDate.getUTCDate() + 2);
      expect(await postForm(page, `/tasks/${taskId}/resize/end/`, { end: nextDate.toISOString().slice(0, 10) })).toBe(200);
      await page.reload();
      await expect(page.locator(`#ms-${milestoneId}`)).not.toHaveAttribute('data-date', oldDate);
      await deliverTeamsNotifications();
      const linkedChanges = webhook.requests.slice(1).filter(r => r.json.summary.includes('Subscribed milestone'));
      expect(linkedChanges).toHaveLength(1);
      expect(linkedChanges[0].json.attachments[0].content.msteams.entities.map(entity => entity.mentioned.id)).toEqual(['demo@example.com']);
      await unfollowProject(anonymousFollow);
      await expect(anonymousFollow.getByRole('button', { name: 'Follow', exact: true })).toBeVisible();
      await page.goto(roadmap);
      await unfollowProject(follow);
      await expect(follow.getByRole('button', { name: 'Follow', exact: true })).toBeVisible();
      await page.goto('/');
      expect(await postForm(page, `/milestones/${milestoneId}/update/`, { title: 'Unsubscribed milestone' })).toBe(200);
      await deliverTeamsNotifications();
      expect(webhook.requests.at(-1).json.attachments[0].content.msteams).toBeUndefined();
      await page.goto('/activity/');
      await expect(page.locator('body')).not.toContainText(webhook.url);
    } finally { await visitorContext.close(); await webhook.close(); }
  });

  test('Teams subscriptions are self-service and scoped to roadmap workspace membership', async ({ appPage: page, browser }) => {
    const roadmap = await enableRoadmap(page);
    await page.goto(roadmap);
    const action = await page.locator('[data-project-subscription]', { hasText: 'API Migration' }).getAttribute('action');
    const otherContext = await browser.newContext();
    const other = await otherContext.newPage();
    try {
      await other.goto(roadmap);
      await expect(other.getByRole('link', { name: 'Sign in to follow projects' })).toHaveCount(0);
      await expect(other.locator('[data-project-subscription]')).toHaveCount(3);
      await other.goto('/accounts/login/');
      await other.locator('input[name=username]').fill('pm2');
      await other.locator('input[name=password]').fill('pm2');
      await other.locator('button[type=submit]').click();
      await other.waitForURL('/');
      // Non-members use the public flow and must supply a Teams address.
      expect(await postForm(other, action, { action: 'follow' })).toBe(400);
      await other.goto(roadmap);
      await expect(other.locator('[data-project-subscription]')).toHaveCount(3);
    } finally { await otherContext.close(); }

    await page.goto('/');
    await page.getByRole('button', { name: 'Sign out', exact: true }).click();
    await page.goto('/accounts/login/');
    await page.locator('input[name=username]').fill('member1');
    await page.locator('input[name=password]').fill('member1');
    await page.locator('button[type=submit]').click();
    await page.waitForURL('/');
    expect((await page.goto('/workspaces/settings/teams/')).status()).toBe(403);
    await page.goto('/profile/');
    expect(await postForm(page, '/workspaces/settings/teams/', { teams_webhook_url: 'https://example.com', action: 'workspace' })).toBe(403);
    await saveTeamsIdentity(page, 'member@example.com');
    await page.goto(roadmap);
    await page.locator('[data-project-subscription]', { hasText: 'API Migration' }).getByRole('button', { name: 'Follow', exact: true }).click();
    await expect(page.locator('[data-project-subscription]', { hasText: 'API Migration' }).getByRole('button', { name: 'Subscribed', exact: true })).toBeVisible();
  });

  test('Teams creation notifications wait for a real milestone title and deletion notifies once', async ({ appPage: page }) => {
    const webhook = await startWebhookServer();
    try {
      await configureTeams(page, webhook.url, ['milestone.created', 'milestone.updated', 'milestone.deleted']);
      await page.goto('/');
      const project = page.locator('.project-group').filter({ hasText: 'API Migration' });
      await project.locator('.left-cell.proj').click();
      await page.locator('#pp-add-milestone').click();
      await placeMilestoneGhost(page, project);
      const id = await page.locator('#milestone-popover').getAttribute('data-milestone-id');
      await expect(page.locator('#milestone-popover input[name=title]')).toHaveValue('New milestone');
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(0);
      await page.locator('#milestone-popover input[name=title]').fill('New customer launch');
      await page.locator('#milestone-popover textarea[name=description]').fill('Customer launch readiness.');
      await page.locator('#milestone-popover button[type=submit]').click();
      await expect(page.locator('#milestone-popover')).toHaveCount(0);
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(1);
      expect(webhook.requests[0].json.summary).toBe('API Migration · Meilenstein erstellt · New customer launch');
      expectTeamsLayout(webhook.requests[0].json.attachments[0].content,
        'API Migration', 'Meilenstein erstellt', 'New customer launch');
      expect(await postForm(page, `/milestones/${id}/update/`, { title: 'New customer launch' })).toBe(200);
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(1);
      expect(await postForm(page, `/milestones/${id}/delete/`, {})).toBe(200);
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(2);
      expect(webhook.requests[1].json.summary).toBe('API Migration · Meilenstein gelöscht · New customer launch');
      expectTeamsLayout(webhook.requests[1].json.attachments[0].content,
        'API Migration', 'Meilenstein gelöscht', 'New customer launch');
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(2);
    } finally { await webhook.close(); }
  });

  test('Teams task deletion notifies the milestone subscribers', async ({ appPage: page }) => {
    const webhook = await startWebhookServer();
    try {
      await configureTeams(page, webhook.url, ['milestone.deleted']);
      await page.goto('/');
      const taskId = await page.locator('.milestone[data-title="v2 API beta"]').getAttribute('data-task-id');
      expect(await postForm(page, `/tasks/${taskId}/delete/`, {})).toBe(200);
      await page.reload();
      await expect(page.locator('.milestone[data-title="v2 API beta"]')).toHaveCount(0);
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(1);
      expect(webhook.requests[0].json.summary).toBe('API Migration · Meilenstein gelöscht · v2 API beta');
    } finally { await webhook.close(); }
  });

  test('Teams project transfers send one message mentioning both projects followers', async ({ appPage: page, browser }) => {
    const webhook = await startWebhookServer();
    const memberContext = await browser.newContext();
    const member = await memberContext.newPage();
    try {
      await configureTeams(page, webhook.url, ['milestone.project_changed', 'milestone.updated']);
      await saveTeamsIdentity(page, 'demo@example.com');
      const roadmap = await enableRoadmap(page);
      await page.goto('/');
      const milestoneId = await page.locator('.milestone[data-title="v2 API beta"]').getAttribute('data-milestone-id');
      const taskId = await page.locator('.milestone[data-title="v2 API beta"]').getAttribute('data-task-id');
      const target = await page.locator('.left-cell.proj', { hasText: 'Onboarding revamp' }).getAttribute('data-project-id');
      await page.goto(roadmap);
      await page.locator('[data-project-subscription]', { hasText: 'API Migration' }).getByRole('button', { name: 'Follow', exact: true }).click();
      await page.locator('[data-project-subscription]', { hasText: 'Onboarding revamp' }).getByRole('button', { name: 'Follow', exact: true }).click();
      await member.goto('/accounts/login/');
      await member.locator('input[name=username]').fill('member1');
      await member.locator('input[name=password]').fill('member1');
      await member.locator('button[type=submit]').click();
      await member.waitForURL('/');
      await saveTeamsIdentity(member, 'member@example.com');
      await member.goto(roadmap);
      await member.locator('[data-project-subscription]', { hasText: 'Onboarding revamp' }).getByRole('button', { name: 'Follow', exact: true }).click();
      await page.goto('/');
      expect(await postForm(page, `/tasks/${taskId}/update/`, { project_id: target })).toBe(200);
      await page.reload();
      await expect(page.locator(`#ms-${milestoneId}`)).toHaveAttribute('data-project-id', target);
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(1);
      const card = webhook.requests[0].json.attachments[0].content;
      expectTeamsLayout(card, 'Onboarding revamp', 'Projekt geändert', 'v2 API beta');
      expect(card.body[3].text).toContain('Projekt: API Migration → Onboarding revamp');
      expect(card.msteams.entities.map(entity => entity.mentioned.id)).toEqual(['demo@example.com', 'member@example.com']);
      // Same UPN on two subscriptions/users is mentioned only once.
      await saveTeamsIdentity(member, 'DEMO@example.com');
      expect(await postForm(page, `/milestones/${milestoneId}/update/`, { title: 'Shared follower' })).toBe(200);
      await deliverTeamsNotifications();
      expect(webhook.requests.at(-1).json.attachments[0].content.msteams.entities).toHaveLength(1);
      await saveTeamsIdentity(member, '');
      await saveTeamsIdentity(page, '');
      expect(await postForm(page, `/milestones/${milestoneId}/update/`, { title: 'No identities' })).toBe(200);
      await deliverTeamsNotifications();
      expect(webhook.requests.at(-1).json.attachments[0].content.msteams).toBeUndefined();
    } finally {
      await memberContext.close();
      await webhook.close();
    }
  });

  test('disconnecting the Teams webhook cancels pending delivery', async ({ appPage: page }) => {
    const webhook = await startWebhookServer();
    try {
      await configureTeams(page, webhook.url);
      await page.goto('/');
      const id = await page.locator('.milestone').first().getAttribute('data-milestone-id');
      expect(await postForm(page, `/milestones/${id}/update/`, { title: 'Never send this' })).toBe(200);
      await page.goto('/workspaces/settings/teams/');
      await page.getByRole('button', { name: 'Disconnect webhook', exact: true }).click();
      await expect(page.locator('#teams-connection-status')).toHaveText('No webhook configured');
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(0);
      await page.reload();
      await expect(page.locator('#teams-connection-status')).toHaveText('No webhook configured');
      await expect(page.locator('#teams-deliveries')).toContainText('Cancelled');
    } finally { await webhook.close(); }
  });

  for (const lockStage of ['before delivery', 'after HTTP acceptance']) {
    test(`Teams worker survives SQLite contention ${lockStage} without resending`, async ({ appPage: page }) => {
      let lock;
      const webhook = await startWebhookServer([200], async () => {
        if (lockStage === 'after HTTP acceptance' && !lock) lock = await holdSQLiteWriteLock();
      });
      try {
        await configureTeams(page, webhook.url);
        await page.goto('/');
        const id = await page.locator('.milestone').first().getAttribute('data-milestone-id');
        expect(await postForm(page, `/milestones/${id}/update/`, { title: 'Concurrent SQLite writer' })).toBe(200);
        await ageNotificationBatches();
        if (lockStage === 'before delivery') lock = await holdSQLiteWriteLock();
        const result = await deliverTeamsNotifications({ advance: false }).then(
          () => ({ code: 0 }), error => ({ code: error.code, stderr: error.stderr }),
        );
        expect(result.code, result.stderr).toBe(0);
        expect(webhook.errors).toEqual([]);
        expect(webhook.requests).toHaveLength(1);
        await deliverTeamsNotifications();
        expect(webhook.requests).toHaveLength(1);
        await page.goto('/workspaces/settings/teams/');
        await expect(page.locator('#teams-deliveries')).toContainText('Sent (1)');
      } finally {
        if (lock) await lock.done;
        await webhook.close();
      }
    });
  }

  test('Teams delivery persists and retries throttled requests without duplicate successful sends', async ({ appPage: page }) => {
    const webhook = await startWebhookServer([429, 200]);
    try {
      await configureTeams(page, webhook.url);
      await page.goto('/');
      const id = await page.locator('.milestone').first().getAttribute('data-milestone-id');
      expect(await postForm(page, `/milestones/${id}/update/`, { title: 'Retry notification' })).toBe(200);
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(1);
      await page.goto('/workspaces/settings/teams/');
      await expect(page.locator('#teams-deliveries')).toContainText('Pending');
      await expect.poll(async () => {
        await deliverTeamsNotifications();
        return webhook.requests.length;
      }, { intervals: [1100], timeout: 10000 }).toBe(2);
      await deliverTeamsNotifications();
      expect(webhook.requests).toHaveLength(2);
      expect(webhook.requests[0].json).toEqual(webhook.requests[1].json);
      await page.reload();
      await expect(page.locator('#teams-deliveries')).toContainText('Sent');
    } finally { await webhook.close(); }
  });
});

// =============================================================================
// Auth + first render
// =============================================================================
test.describe('auth + page render', () => {
  test('session survives another localhost app replacing the default session cookie', async ({ appPage: page }) => {
    // Cookies are shared across ports: simulate another Django app on 8111.
    await page.context().addCookies([{
      name: 'sessionid', value: 'another-django-app-session',
      url: 'http://localhost:8111', httpOnly: true, sameSite: 'Lax',
    }]);
    await page.reload();
    await expect(page).toHaveURL('/');
    await expect(page.locator('#grid-scroll')).toBeVisible();
    await expect(page.locator('.sidebar-user .user-name')).toHaveText('demo');
    const cookies = await page.context().cookies();
    expect(cookies.find(cookie => cookie.name === 'nano_pm_sessionid')?.httpOnly).toBe(true);
    expect(cookies.find(cookie => cookie.name === 'sessionid')?.value).toBe('another-django-app-session');
  });

  test('login form renders readable labeled daisyUI fields', async ({ page, request }) => {
    await reset(request);
    await page.goto('/accounts/login/');
    await expect(page.locator('.login-card fieldset.fieldset')).toHaveClass(/\bbg-base-200\b/);
    await expect(page.locator('.login-card .fieldset-legend')).toHaveText('Login');
    await expect(page.locator('.login-card label.label')).toHaveText(['Username', 'Password']);
    for (const name of ['username', 'password']) {
      const input = page.locator(`input[name=${name}]`);
      await expect(input).toBeVisible();
      await expect(input).toHaveCSS('font-size', '16px');
      await expect(input).toHaveClass(/\binput\b/);
    }
  });

  test('an unauthenticated request to / redirects to login', async ({ page, request }) => {
    await reset(request);
    const r = await page.goto('/');
    expect(r.url()).toContain('/accounts/login/');
  });

  test('demo / demo logs in and lands on the chart', async ({ page, request }) => {
    await reset(request);
    await loginThroughUI(page);
    await expect(page.locator('.sidebar-brand')).toHaveText('nano-pm');
    await expect(page.locator('#grid-scroll')).toBeVisible();
  });

  test('theme toggle switches to dark mode and persists', async ({ appPage: page }) => {
    await page.evaluate(() => localStorage.removeItem('nano-theme'));
    await page.reload();

    await expect(page.locator('html')).toHaveAttribute('data-theme', 'light');
    await page.getByRole('button', { name: 'Switch to dark mode' }).click();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
    await expect(page.getByRole('button', { name: 'Switch to light mode' })).toBeVisible();

    await page.reload();
    await expect(page.locator('html')).toHaveAttribute('data-theme', 'dark');
  });

  test('session sidebar width is server-rendered before app JS loads', async ({ page, request }) => {
    await reset(request);
    await login(page);
    await page.evaluate(async () => {
      const csrf = document.querySelector('meta[name="csrf-token"]').content;
      await fetch('/ui/sidebar-width/', {
        method: 'POST',
        headers: { 'X-CSRFToken': csrf, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'width=320',
      });
    });

    await page.route('**/static/js/nano.js', route => route.fulfill({
      status: 200,
      contentType: 'application/javascript',
      body: '',
    }));

    await page.goto('/');
    await expect(page.locator('#grid')).toBeVisible();

    const layout = await page.evaluate(() => {
      const htmlStyle = getComputedStyle(document.documentElement);
      const cell = document.querySelector('.left-cell').getBoundingClientRect();
      const gridStyle = getComputedStyle(document.getElementById('grid'));
      return {
        leftW: parseFloat(htmlStyle.getPropertyValue('--left-w')),
        cellWidth: cell.width,
        gridTemplateColumns: gridStyle.gridTemplateColumns,
      };
    });

    expect(layout.leftW).toBe(320);
    expect(layout.cellWidth).toBe(320);
    expect(layout.gridTemplateColumns).toContain('320px');
  });
});

// =============================================================================
// Activity log
// =============================================================================
test.describe('planning permissions', () => {
  async function seedIds() {
    return mcp.db(`
ws = Workspace.objects.get(name="demo's workspace")
t = lambda title: Task.objects.get(project__workspace=ws, title=title)
print(json.dumps({
  'research': t('User research interviews').pk, 'tutorial': t('Tutorial flow v2').pk,
  'spike': t('Spike on auth changes').pk, 'audit': t('Audit IAM policies').pk,
  'onboarding': Project.objects.get(workspace=ws, name='Onboarding revamp').pk,
  'api': Project.objects.get(workspace=ws, name='API Migration').pk,
  'infra': Project.objects.get(workspace=ws, name='Infra hardening').pk,
  'soft': Milestone.objects.get(project__workspace=ws, title='Soft launch').pk,
}))`);
  }

  test('members cannot change tasks or dependencies they may not edit', async ({ appPage: page }) => {
    const ids = await seedIds();
    const before = await mcp.db(`
t = Task.objects.get(pk=${ids.research}); m = Milestone.objects.get(pk=${ids.soft})
print(json.dumps([t.title, str(t.start), str(t.end), t.project_id, m.title, str(m.date), Task.objects.count(), Milestone.objects.count(), Dependency.objects.count()]))`);
    await signInAs(page, 'member1');
    const day = '2031-01-01';
    expect(await postForm(page, `/tasks/${ids.research}/update/`, { title: 'Hacked' })).toBe(403);
    expect(await postForm(page, `/tasks/${ids.research}/delete/`, {})).toBe(403);
    // "Soft launch" follows a task member1 may not edit, so moving it is refused.
    expect(await postForm(page, `/milestones/${ids.soft}/update/`, { date: day, reason: 'Because I can' })).toBe(403);
    // Gesture endpoints re-render the unchanged chart instead of failing.
    await postForm(page, `/tasks/${ids.research}/move/`, { start: day });
    await postForm(page, `/tasks/${ids.research}/resize/start/`, { start: '2020-01-01' });
    await postForm(page, `/tasks/${ids.research}/resize/end/`, { end: '2035-01-01' });
    await postForm(page, '/tasks/move-many/', { task_ids: String(ids.research), delta_days: '5' });
    await postForm(page, `/milestones/${ids.soft}/move/`, { date: day, reason: 'Because I can' });
    await postForm(page, '/dependencies/', { predecessor: ids.research, successor: ids.audit });
    await postForm(page, `/dependencies/${ids.research}/${ids.tutorial}/delete/`, {});
    const after = await mcp.db(`
t = Task.objects.get(pk=${ids.research}); m = Milestone.objects.get(pk=${ids.soft})
print(json.dumps([t.title, str(t.start), str(t.end), t.project_id, m.title, str(m.date), Task.objects.count(), Milestone.objects.count(), Dependency.objects.count()]))`);
    expect(after).toEqual(before);
  });

  test('any member may add tasks and manage milestones in any project', async ({ appPage: page }) => {
    const ids = await seedIds();
    await signInAs(page, 'member1');
    const day = '2031-01-01';
    expect(await postForm(page, '/tasks/create/', { project_id: ids.onboarding, start: day, end: '2031-01-05' })).toBe(200);
    expect(await postForm(page, `/projects/${ids.onboarding}/milestones/`, { date: day })).toBe(200);
    expect(await postForm(page, `/milestones/${ids.soft}/update/`, { title: 'Soft launch, renamed' })).toBe(200);
    const state = await mcp.db(`print(json.dumps([Task.objects.filter(project_id=${ids.onboarding}).count(), Milestone.objects.filter(project_id=${ids.onboarding}).count(), Milestone.objects.get(pk=${ids.soft}).title]))`);
    expect(state).toEqual([4, 2, 'Soft launch, renamed']);
    const member = await mcp.setup(page, { user: 'member1', caps: ['core.read', 'core.write'] });
    const task = (await member.mutate('create_task', { project_id: ids.onboarding, title: 'Agent task', start: day, end: '2031-01-03' })).item;
    const milestone = (await member.mutate('create_milestone', { project_id: ids.onboarding, title: 'Agent checkpoint', date: day })).item;
    await member.mutate('delete_milestone', { id: milestone.id, if_match: milestone.revision });
    expect(task.project_id).toBe(ids.onboarding);
  });

  test('moving a task into another project requires leading that project', async ({ appPage: page }) => {
    const ids = await seedIds();
    await signInAs(page, 'member1');
    // member1 (Alex) is assigned to the spike, so may edit it, but leads no project.
    expect(await postForm(page, `/tasks/${ids.spike}/update/`, { project_id: ids.infra })).toBe(403);
    expect(await mcp.db(`print(json.dumps(Task.objects.get(pk=${ids.spike}).project_id))`)).toBe(ids.api);
    expect(await postForm(page, `/tasks/${ids.spike}/update/`, { title: 'Spike, renamed', project_id: ids.api })).toBe(200);
    const member = await mcp.setup(page, { user: 'member1', caps: ['core.read', 'core.write'] });
    const task = (await member.call('get_task', { ...member.scope, id: ids.spike })).item;
    expect(JSON.stringify(await member.raw('update_task', { ...member.scope, operation_id: mcp.randomUUID(), id: ids.spike, if_match: task.revision, project_id: ids.infra }))).toContain('forbidden');

    await mcp.db(`Project.objects.get(pk=${ids.infra}).responsible_people.add(Person.objects.get(name='Alex Chen'))\nprint('null')`);
    expect(await postForm(page, `/tasks/${ids.spike}/update/`, { project_id: ids.infra })).toBe(200);
    expect(await mcp.db(`print(json.dumps(Task.objects.get(pk=${ids.spike}).project_id))`)).toBe(ids.infra);
  });

  test('members delete only empty projects they created; PMs delete any', async ({ appPage: page }) => {
    const ids = await seedIds();
    await mcp.db(`Project.objects.get(pk=${ids.api}).responsible_people.add(Person.objects.get(name='Alex Chen'))\nprint('null')`);
    await signInAs(page, 'member1');

    // Leading a project no longer grants deleting it.
    await page.locator('.left-cell.proj', { hasText: 'API Migration' }).click();
    await expect(page.locator('#project-popover')).toBeVisible();
    await expect(page.locator('#project-popover button', { hasText: 'Delete project' })).toHaveCount(0);
    expect(await postForm(page, `/projects/${ids.api}/delete/`, {})).toBe(403);

    // A member's own empty project can be deleted from its popover.
    await page.keyboard.press('Escape');
    await page.locator('.add-project-row').last().click();
    const created = page.locator('.left-cell.proj', { hasText: 'New project' });
    await expect(created).toHaveCount(1);
    const ownId = await created.getAttribute('data-project-id');
    expect(await mcp.db(`print(json.dumps(Project.objects.get(pk=${ownId}).created_by.username))`)).toBe('member1');
    await created.click();
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#project-popover button', { hasText: 'Delete project' }).click();
    await expect(page.locator('.left-cell.proj', { hasText: 'New project' })).toHaveCount(0);

    // Once it holds work, it is no longer theirs to delete.
    await page.locator('.add-project-row').last().click();
    const second = page.locator('.left-cell.proj', { hasText: 'New project' });
    const secondId = await second.getAttribute('data-project-id');
    await mcp.db(`Task.objects.create(project_id=${secondId}, title='Real work', start=timezone.localdate(), end=timezone.localdate()+timedelta(days=2))\nprint('null')`);
    expect(await postForm(page, `/projects/${secondId}/delete/`, {})).toBe(403);
    expect(await mcp.db(`print(json.dumps(Project.objects.filter(pk=${secondId}).exists()))`)).toBe(true);

    // MCP follows the same rules, and members may create projects there too.
    const member = await mcp.setup(page, { user: 'member1', caps: ['core.read', 'core.write'] });
    const mine = (await member.mutate('create_project', { name: 'Agent scratch' })).item;
    await member.mutate('delete_project', { id: mine.id, if_match: mine.revision });
    const api = (await member.call('get_project', { ...member.scope, id: ids.api })).item;
    expect(JSON.stringify(await member.raw('delete_project', { ...member.scope, operation_id: mcp.randomUUID(), id: ids.api, if_match: api.revision }))).toContain('forbidden');
  });

  test('connecting a task from the milestone side moves the milestone to the task end', async ({ appPage: page }) => {
    const ids = await seedIds();
    const setup = await mcp.db(`
t = Task.objects.get(title='Migrate /users endpoints')
m = Milestone.objects.create(project=t.project, title='Free checkpoint', date=t.end - timedelta(days=3), require_move_reason=True)
print(json.dumps({'milestone': m.pk, 'task': t.pk, 'end': str(t.end)}))`);
    await page.reload();
    const milestone = page.locator(`#ms-${setup.milestone}`);
    await milestone.scrollIntoViewIfNeeded();
    const box = await milestone.boundingBox();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    const editor = page.locator('#milestone-popover');
    await expect(editor).toBeVisible();
    await editor.locator(`#milestone-task-proposals [data-task-id="${setup.task}"]`).getByRole('button', { name: 'Connect' }).click();

    // The milestone requires a reason, and connecting moves it.
    const dialog = page.locator('#milestone-move-dialog');
    await expect(dialog).toBeVisible();
    await dialog.locator('textarea[name=reason]').fill('Tied to the users migration');
    await dialog.locator('#milestone-move-submit').click();
    await expect(milestone).toHaveAttribute('data-task-id', String(setup.task));
    await expect(milestone).toHaveAttribute('data-date', setup.end);
    expect(await mcp.db(`print(json.dumps(ActivityEvent.objects.filter(action='milestone.moved', entity_id=${setup.milestone}).values_list('metadata__reason', flat=True).first()))`)).toBe('Tied to the users migration');
  });
});

// =============================================================================
// App sidebar
// =============================================================================
test.describe('app sidebar', () => {
  test('My Profile menu item opens the profile and highlights the active page', async ({ appPage: page }) => {
    const menu = page.locator('.drawer-side .menu');
    const profile = menu.getByRole('link', { name: 'My Profile', exact: true });
    await expect(profile).toBeVisible();
    await expect(profile).toHaveAttribute('href', '/profile/');
    await profile.click();
    await page.waitForURL('/profile/');
    await expect(profile).toHaveClass(/menu-active/);
    await expect(page.getByRole('heading', { name: 'My profile', exact: true })).toBeVisible();
    await page.locator('.lang-btn', { hasText: 'DE' }).click();
    await expect(menu.getByRole('link', { name: 'Mein Profil', exact: true })).toHaveClass(/menu-active/);
  });

  test('sidebar shell precedes the page content in document order', async ({ appPage: page }) => {
    const sidebarBeforeContent = await page.locator('.drawer').evaluate((drawer) => {
      const sidebar = drawer.querySelector(':scope > .drawer-side');
      const content = drawer.querySelector(':scope > .drawer-content');
      return Boolean(sidebar.compareDocumentPosition(content) & Node.DOCUMENT_POSITION_FOLLOWING);
    });

    expect(sidebarBeforeContent).toBe(true);
  });

  test('sidebar shows brand, nav links, workspace name, and user area', async ({ appPage: page }) => {
    const sidebar = page.locator('.drawer-side');
    await expect(sidebar).toBeVisible();

    // Brand
    await expect(sidebar.locator('.sidebar-brand')).toHaveText('nano-pm');

    // Nav links — Projects, Resources
    const nav = sidebar.locator('.menu');
    await expect(nav.locator('a', { hasText: 'Projects' })).toBeVisible();
    await expect(nav.locator('a', { hasText: 'Resources' })).toBeVisible();
    await expect(nav.locator('a', { hasText: 'Projects' })).toHaveCSS('font-size', '16px');
    await expect(sidebar.getByRole('button', { name: 'Switch to dark mode' })).toHaveCSS('font-size', '16px');
    await expect(sidebar.locator('#workspace-name')).toHaveCSS('font-size', '16px');
    await expect(sidebar.locator('.lang-btn', { hasText: 'EN' })).toHaveCSS('font-size', '16px');

    await sidebar.getByRole('button', { name: 'Switch workspace' }).click();
    const workspaceMenu = page.locator('#workspace-menu');
    await expect(workspaceMenu.locator('.workspace-menu-header').first()).toHaveCSS('font-size', '16px');
    await expect(workspaceMenu.locator('.workspace-item').first()).toHaveCSS('font-size', '16px');
    await expect(workspaceMenu.getByRole('button', { name: 'Create new workspace', exact: true })).toHaveCSS('font-size', '16px');

    // Projects link is active on the main page
    await expect(nav.locator('a', { hasText: 'Projects' })).toHaveClass(/menu-active/);

    // Workspace name visible in sidebar
    await expect(sidebar.locator('#workspace-name')).toHaveText("demo's workspace");

    // User area
    await expect(sidebar.locator('.sidebar-user')).toContainText('demo');
  });

  test('sidebar nav links navigate between views', async ({ appPage: page }) => {
    const nav = page.locator('.drawer-side .menu');

    // Click Resources
    await nav.locator('a', { hasText: 'Resources' }).click();
    await page.waitForURL('**/resources/');
    await expect(nav.locator('a', { hasText: 'Resources' })).toHaveClass(/menu-active/);

    // Click back to Projects
    await nav.locator('a', { hasText: 'Projects' }).click();
    await page.waitForURL(/\/$/);
    await expect(nav.locator('a', { hasText: 'Projects' })).toHaveClass(/menu-active/);
  });

  test('People lives in a workspace settings tab instead of the sidebar', async ({ appPage: page }) => {
    await expect(page.locator('.drawer-side .menu a', { hasText: 'People' })).toHaveCount(0);
    await page.getByRole('link', { name: 'Workspace settings', exact: true }).click();
    const tabs = page.getByRole('navigation', { name: 'Settings sections', exact: true });
    await tabs.getByRole('link', { name: 'People', exact: true }).click();
    await expect(page).toHaveURL(/\/workspaces\/settings\/people\/$/);
    await expect(tabs.getByRole('link', { name: 'People', exact: true })).toHaveAttribute('aria-current', 'page');
    await expect(page.locator('#people-content .person-row')).toHaveCount(3);
    await page.fill('.add-person-form input[name=name]', 'Jamie Park');
    await page.click('.add-person-form button[type=submit]');
    await expect(page.locator('#people-content .person-row')).toHaveCount(4);
    await page.goto('/people/');
    await expect(page).toHaveURL(/\/workspaces\/settings\/people\/$/);
  });

  test('members cannot open the People settings tab', async ({ appPage: page }) => {
    await signInAs(page, 'member1');
    expect((await page.goto('/workspaces/settings/people/')).status()).toBe(403);
    expect((await page.goto('/people/')).status()).toBe(403);
  });
});


// =============================================================================
// Per-person invitation
// =============================================================================
test.describe('per-person invitation', () => {
  test('PM can generate an invite link for an unlinked person and a new user can join through it', async ({ appPage: page, browser }) => {
    // Navigate to People page
    await page.goto('/workspaces/settings/people/');

    // Sam Patel is seeded without a linked user — should have an Invite button
    const samRow = page.locator('.person-row').filter({ has: page.locator('input[value="Sam Patel"]') });
    await expect(samRow).toBeVisible();
    const inviteBtn = samRow.locator('button', { hasText: 'Invite' });
    await expect(inviteBtn).toBeVisible();

    // Click Invite — should reveal an invite link
    await inviteBtn.click();
    const linkInput = page.locator('#invite-link-slot input[readonly]');
    await expect(linkInput).toBeVisible();
    const inviteUrl = await linkInput.inputValue();
    expect(inviteUrl).toContain('/invite/');

    // New user visits the invite link in a fresh browser context
    const newCtx = await browser.newContext();
    const newPage = await newCtx.newPage();
    await newPage.goto(inviteUrl);

    // Signup form shows workspace and person context
    await expect(newPage.locator('#invite-username')).toBeVisible();

    // Sign up
    await newPage.fill('#invite-username', 'sampatel');
    await newPage.fill('#invite-password', 'sampatel123');
    await newPage.getByRole('button', { name: 'Sign up & join' }).click();
    await newPage.waitForURL('**/');

    // New user lands in the workspace
    await expect(newPage.locator('#workspace-name')).toHaveText("demo's workspace");

    // Back on the PM's People settings — Sam Patel should now be linked
    await page.reload();
    const samLinked = page.locator('.person-row').filter({ has: page.locator('input[value="Sam Patel"]') });
    await expect(samLinked.locator('.person-username')).toContainText('sampatel');

    await newCtx.close();
  });

  test('invitation links work once, expire, and a new link replaces the old one', async ({ appPage: page, browser }) => {
    await page.goto('/workspaces/settings/people/');
    const row = name => page.locator('.person-row').filter({ has: page.locator(`input[value="${name}"]`) });
    const link = page.locator('#invite-link-slot input[readonly]');
    await row('Sam Patel').locator('button', { hasText: 'Invite' }).click();
    const first = await link.inputValue();
    await row('Sam Patel').locator('button', { hasText: 'Invite' }).click();
    await expect(link).not.toHaveValue(first);
    const second = await link.inputValue();
    await row('Riley Wong').locator('button', { hasText: 'Invite' }).click();
    await expect(link).not.toHaveValue(second);
    const riley = await link.inputValue();
    await mcp.db(`
from datetime import timedelta
from django.utils import timezone
Invitation.objects.filter(person__name='Riley Wong').update(expires_at=timezone.now() - timedelta(minutes=1))
print(json.dumps(True))`);

    const ctx = await browser.newContext();
    const visitor = await ctx.newPage();
    expect((await visitor.goto(first)).status()).toBe(404);
    expect((await visitor.goto(riley)).status()).toBe(404);
    await visitor.goto(second);
    await visitor.fill('#invite-username', 'sampatel');
    await visitor.fill('#invite-password', 'sampatel123');
    await visitor.getByRole('button', { name: 'Sign up & join' }).click();
    await visitor.waitForURL('**/');
    await ctx.clearCookies();
    expect((await visitor.goto(second)).status()).toBe(404);
    await ctx.close();
  });

  test('an existing account joins through an invitation, signed in or by signing in', async ({ appPage: page, browser }) => {
    const links = await mcp.db(`
from django.contrib.auth import get_user_model
get_user_model().objects.create_user('outsider', password='outsider')
from actions.manage_people import issue_person_invite
ws = Workspace.objects.get(name="demo's workspace")
print(json.dumps([issue_person_invite(workspace=ws, person_id=Person.objects.get(workspace=ws, name=n).pk).token for n in ['Sam Patel', 'Riley Wong']]))`);
    const [samUrl, rileyUrl] = links.map(token => `/invite/${token}/`);

    // Signed in elsewhere: one click links the account and switches workspace.
    await signInAs(page, 'pm2');
    await page.goto(samUrl);
    await page.getByRole('button', { name: "Join demo's workspace", exact: true }).click();
    await page.waitForURL('**/');
    await expect(page.locator('#workspace-name')).toHaveText("demo's workspace");

    // Already a member: the invitation stays unused.
    await signInAs(page, 'member1');
    await page.goto(rileyUrl);
    await expect(page.getByText('You are already a member of this workspace.')).toBeVisible();
    await expect(page.getByRole('button', { name: "Join demo's workspace", exact: true })).toHaveCount(0);

    // Signed out: sign in with an existing account on the invitation page.
    const ctx = await browser.newContext({ baseURL: new URL(page.url()).origin });
    const visitor = await ctx.newPage();
    await visitor.goto(rileyUrl);
    await visitor.fill('#invite-signin-username', 'outsider');
    await visitor.fill('#invite-signin-password', 'outsider');
    await visitor.getByRole('button', { name: 'Sign in & join', exact: true }).click();
    await visitor.waitForURL('**/');
    await expect(visitor.locator('#workspace-name')).toHaveText("demo's workspace");
    await ctx.close();

    const state = await mcp.db(`
ws = Workspace.objects.get(name="demo's workspace")
print(json.dumps({
  'people': {p.name: p.user.username for p in Person.objects.filter(workspace=ws, user__isnull=False).select_related('user')},
  'roles': sorted(Membership.objects.filter(workspace=ws, user__username__in=['pm2', 'outsider']).values_list('role', flat=True)),
  'invitations': Invitation.objects.filter(workspace=ws).count(),
  'joined': sorted(ActivityEvent.objects.filter(workspace=ws, action='person.joined').values_list('entity_label', flat=True)),
}))`);
    expect(state).toEqual({
      people: { 'Alex Chen': 'member1', 'Sam Patel': 'pm2', 'Riley Wong': 'outsider' },
      roles: ['member', 'member'],
      invitations: 0,
      joined: ['Riley Wong', 'Sam Patel'],
    });
  });

  test('only PMs manage people, teams and invitations, and only people without an account are invited', async ({ appPage: page }) => {
    const ids = await mcp.db(`
ws = Workspace.objects.get(name="demo's workspace")
team = Team.objects.create(workspace=ws, name='Platform')
print(json.dumps({'sam': Person.objects.get(workspace=ws, name='Sam Patel').pk, 'alex': Person.objects.get(workspace=ws, name='Alex Chen').pk, 'team': team.pk}))`);
    // A blank team name neither creates nor renames a team.
    expect(await postForm(page, '/teams/create/', { name: '  ' })).toBe(200);
    expect(await postForm(page, `/teams/${ids.team}/update/`, { name: '  ' })).toBe(200);
    // People with an account cannot be invited again.
    expect(await postForm(page, `/people/${ids.alex}/invite-link/`, {})).toBe(409);
    const pm = await mcp.setup(page, { user: 'demo', caps: ['core.read', 'core.write', 'workspace.admin', 'sharing.links'] });
    const alex = (await pm.call('get_person', { ...pm.scope, id: ids.alex })).item;
    const refused = await pm.raw('create_person_invite', { ...pm.scope, operation_id: mcp.randomUUID(), id: alex.id, if_match: alex.revision });
    expect(JSON.stringify(refused)).toMatch(/already has an account/);

    const snapshot = () => mcp.db(`
ws = Workspace.objects.get(name="demo's workspace")
print(json.dumps([sorted(Person.objects.filter(workspace=ws).values_list('name', flat=True)), sorted(Team.objects.filter(workspace=ws).values_list('name', flat=True)), Invitation.objects.count(), sorted(Person.objects.get(pk=${ids.sam}).teams.values_list('name', flat=True))]))`);
    const before = await snapshot();
    expect(before[1].filter(name => !name.trim())).toEqual([]);
    expect(before[1]).toContain('Platform');
    expect(before[2]).toBe(0);

    await signInAs(page, 'member1');
    for (const [url, fields] of [
      ['/people/create/', { name: 'Intruder' }],
      [`/people/${ids.sam}/update/`, { name: 'Renamed' }],
      [`/people/${ids.sam}/teams/`, { team_ids: String(ids.team) }],
      [`/people/${ids.sam}/invite-link/`, {}],
      ['/teams/create/', { name: 'Shadow team' }],
      [`/teams/${ids.team}/update/`, { name: 'Renamed team' }],
      [`/teams/${ids.team}/delete/`, {}],
      [`/people/${ids.sam}/delete/`, {}],
    ]) expect(await postForm(page, url, fields), url).toBe(403);
    expect(await snapshot()).toEqual(before);
  });

  test('a PM deletes the workspace by typing its name', async ({ appPage: page }) => {
    await signInAs(page, 'multi1');
    expect(await postForm(page, '/workspaces/delete/', { confirmation: "demo's workspace" })).toBe(403);
    await signInAs(page, 'demo');
    await page.goto('/workspaces/settings/');
    const zone = page.getByRole('region', { name: 'Delete workspace', exact: true });
    const confirm = zone.getByLabel("Type demo's workspace to confirm", { exact: true });
    const button = zone.getByRole('button', { name: 'Delete workspace', exact: true });
    await expect(button).toBeDisabled();
    await confirm.fill("demo's");
    await expect(button).toBeDisabled();
    await confirm.fill("demo's workspace");
    await button.click();
    await page.waitForURL('**/');
    await expect(page.getByRole('heading', { name: 'Create a workspace', exact: true })).toBeVisible();
    const state = await mcp.db(`print(json.dumps([list(Workspace.objects.values_list('name', flat=True)), Project.objects.count(), Person.objects.count(), list(get_user_model().objects.filter(username__in=['demo', 'member1']).order_by('username').values_list('username', flat=True))]))`);
    expect(state[0]).toEqual(["pm2's workspace"]);
    expect(state[3]).toEqual(['demo', 'member1']);
  });

  test('disabling the public roadmap revokes its link', async ({ appPage: page }) => {
    const first = await enableRoadmap(page);
    expect((await page.request.get(first)).status()).toBe(200);
    await page.getByRole('button', { name: 'Disable public roadmap' }).click();
    expect((await page.request.get(first)).status()).toBe(404);
    const second = await enableRoadmap(page);
    expect(second).not.toBe(first);
    expect((await page.request.get(first)).status()).toBe(404);
    expect((await page.request.get(second)).status()).toBe(200);
  });
});

// =============================================================================
// Removed board view
// =============================================================================
test.describe('removed board view', () => {
  test('sidebar no longer links to a task board', async ({ appPage: page }) => {
    const nav = page.locator('.drawer-side .menu');
    await expect(nav.locator('a', { hasText: 'Tasks' })).toHaveCount(0);
  });

  test('the former task board URL is gone', async ({ appPage: page }) => {
    const response = await page.goto('/tasks/');
    expect(response.status()).toBe(404);
  });
});

// =============================================================================
// i18n — German translations
// =============================================================================
test.describe('i18n (German)', () => {
  test('defaults to English in the sidebar nav', async ({ appPage: page }) => {
    const nav = page.locator('.drawer-side .menu');
    await expect(nav.locator('a', { hasText: 'Projects' })).toBeVisible();
    await expect(nav.locator('a', { hasText: 'Resources' })).toBeVisible();
    // EN is the active language button.
    await expect(page.locator('.lang-btn', { hasText: 'EN' })).toHaveClass(/active/);
  });

  test('the DE switcher translates the sidebar nav, and EN switches back', async ({ appPage: page }) => {
    await page.locator('.lang-btn', { hasText: 'DE' }).click();
    const nav = page.locator('.drawer-side .menu');
    await expect(nav.locator('a', { hasText: 'Projekte' })).toBeVisible();
    await expect(nav.locator('a', { hasText: 'Ressourcen' })).toBeVisible();
    await expect(page.locator('.sign-out-btn')).toHaveText('Abmelden');
    await expect(page.locator('.lang-btn', { hasText: 'DE' })).toHaveClass(/active/);
    const sortButton = page.locator('#project-sort-toggle');
    await expect(sortButton.locator('.sort-label-inactive')).toHaveText('Reihenfolge anpassen');
    await expect(sortButton.locator('.sort-label-inactive')).toBeVisible();
    await sortButton.click();
    await expect(sortButton.locator('.sort-label-active')).toHaveText('Sortieren beenden');
    await expect(sortButton.locator('.sort-label-active')).toBeVisible();

    // The choice persists across navigation (language cookie / session).
    await page.goto('/workspaces/settings/people/');
    await expect(page.getByRole('heading', { level: 2, name: 'Personen', exact: true }).first()).toBeVisible();
    await expect(page.locator('main')).toContainText('Teammitglieder, die du Aufgaben zuweisen kannst.');

    // Switch back to English.
    await page.locator('.lang-btn', { hasText: 'EN' }).click();
    await expect(page.locator('.drawer-side .menu a', { hasText: 'Projects' })).toBeVisible();
  });

  test('workspace creation uses the German button and dialog label', async ({ appPage: page }) => {
    await page.getByRole('button', { name: 'DE', exact: true }).click();
    await page.getByRole('button', { name: 'Arbeitsbereich wechseln', exact: true }).click();
    await page.getByRole('button', { name: 'Neuen Arbeitsbereich erstellen', exact: true }).click();
    const dialog = page.getByRole('dialog', { name: 'Neuen Arbeitsbereich erstellen', exact: true });
    await expect(dialog.getByLabel('Arbeitsbereichsname', { exact: true })).toBeFocused();
  });

  test('day zoom axis labels are translated', async ({ appPage: page }) => {
    await page.locator('.lang-btn', { hasText: 'DE' }).click();
    await expect(page.locator('.drawer-side .menu a', { hasText: 'Projekte' })).toBeVisible();
    await page.goto('/?zoom=day');

    const labels = await page.locator('#time-axis .axis-day-name').evaluateAll(days =>
      days.map(day => day.textContent?.trim()),
    );
    expect(labels).toEqual(expect.arrayContaining(['Mo', 'Di', 'Mi', 'Do', 'Fr', 'Sa', 'So']));
    await expect(page.locator('#time-axis .axis-week').first()).toContainText('KW');
  });

  test('today line position remains valid in German locale', async ({ appPage: page }) => {
    await page.locator('.lang-btn', { hasText: 'DE' }).click();
    await expect(page.locator('#today-line')).toBeVisible();

    const left = await page.locator('#today-line').evaluate(el => el.style.left);
    expect(left).toMatch(/^\d+(?:\.\d+)?px$/);
  });

  test('resource view collapse toggle is translated', async ({ appPage: page }) => {
    await page.locator('.lang-btn', { hasText: 'DE' }).click();
    await page.goto('/resources/');

    const button = page.locator('#collapse-all-btn');
    await expect(button).toHaveText('Alle einklappen');
    await button.click();
    await expect(button).toHaveText('Alle ausklappen');
  });

  for (const [kind, selector] of [
    ['task', '.bar:has-text("Migrate /users endpoints")'],
    ['milestone', '.chart-row.proj .milestone'],
    ['project', '.left-cell.proj:has-text("API Migration")'],
  ]) {
    test(`${kind} save button says Speichern in German`, async ({ appPage: page }) => {
      await page.locator('.lang-btn', { hasText: 'DE' }).click();
      await expect(page.locator('.lang-btn', { hasText: 'DE' })).toHaveClass(/active/);
      await page.locator(selector).first().click();
      await expect(page.locator(`#${kind}-popover button[type=submit]`)).toHaveText('Speichern');
    });
  }

  test('task popover labels are translated', async ({ appPage: page }) => {
    await page.locator('.lang-btn', { hasText: 'DE' }).click();
    await expect(page.locator('.drawer-side .menu a', { hasText: 'Projekte' })).toBeVisible();

    // Open a task popover and check translated field labels.
    await page.locator('.bar', { hasText: 'Migrate /users endpoints' }).click();
    const pop = page.locator('#task-popover');
    await expect(pop).toBeVisible();
    await expect(pop.locator('label', { hasText: 'Titel' })).toBeVisible();
    await expect(pop.locator('label', { hasText: 'Beschreibung' })).toBeVisible();
    await expect(pop.locator('select[name=status]')).toHaveCount(0);
  });

  test('honors the Accept-Language header without an explicit switch', async ({ browser, request }) => {
    await reset(request);
    const ctx = await browser.newContext({ locale: 'de-DE' });
    const page = await ctx.newPage();
    // Log in fresh in this German-locale context.
    await page.goto('/accounts/login/');
    await expect(page.locator('.login-card .hint').first()).toHaveText('Melde dich bei deinen Projekten an.');
    await page.fill('input[name=username]', 'demo');
    await page.fill('input[name=password]', 'demo');
    await page.click('button[type=submit]');
    await page.waitForURL('/');
    await expect(page.locator('.drawer-side .menu a', { hasText: 'Ressourcen' })).toBeVisible();
    await ctx.close();
  });
});

// =============================================================================
// Project completion (manual status flag + show-completed filter)
// =============================================================================
test.describe('project completion', () => {
  test('marking a project complete hides it from the chart by default', async ({ appPage: page }) => {
    await expect(page.locator('.left-cell.proj')).toHaveCount(3);

    // Open the project popover and mark it complete.
    await page.locator('.left-cell.proj', { hasText: 'API Migration' }).click();
    await page.waitForSelector('#project-popover');
    await page.click('#pp-toggle-complete');

    // Completed projects are hidden by default → the row disappears.
    await expect(page.locator('.left-cell.proj', { hasText: 'API Migration' })).toHaveCount(0);
    await expect(page.locator('.left-cell.proj')).toHaveCount(2);
  });

  test('the show-completed toggle reveals completed projects at the bottom, dimmed', async ({ appPage: page }) => {
    await page.locator('.left-cell.proj', { hasText: 'API Migration' }).click();
    await page.waitForSelector('#project-popover');
    await page.click('#pp-toggle-complete');
    await expect(page.locator('.left-cell.proj', { hasText: 'API Migration' })).toHaveCount(0);

    // Flip the topbar filter on.
    await page.click('#show-completed-toggle');

    const proj = page.locator('.left-cell.proj', { hasText: 'API Migration' });
    await expect(proj).toHaveCount(1);
    await expect(proj).toHaveClass(/completed/);
    await expect(page.locator('.left-cell.proj')).toHaveText([
      /Onboarding revamp/,
      /Infra hardening/,
      /API Migration/,
    ]);
  });

  test('completion controls are translated (de)', async ({ appPage: page }) => {
    await page.locator('.lang-btn', { hasText: 'DE' }).click();
    await expect(page.locator('#show-completed-toggle')).toHaveText(/Erledigte anzeigen/);

    await page.locator('.left-cell.proj', { hasText: 'API Migration' }).click();
    await page.waitForSelector('#project-popover');
    await expect(page.locator('label[for="project-responsible-people"]')).toHaveText('Verantwortliche');
    await expect(page.locator('#pp-toggle-complete')).toHaveText(/Als erledigt markieren/);
  });

  test('reopening a completed project keeps it visible with the filter off', async ({ appPage: page }) => {
    // Complete it.
    await page.locator('.left-cell.proj', { hasText: 'API Migration' }).click();
    await page.waitForSelector('#project-popover');
    await page.click('#pp-toggle-complete');
    await expect(page.locator('.left-cell.proj')).toHaveCount(2);

    // Reveal completed, reopen it.
    await page.click('#show-completed-toggle');
    await page.locator('.left-cell.proj', { hasText: 'API Migration' }).click();
    await page.waitForSelector('#project-popover');
    await page.click('#pp-toggle-complete');

    // Turn the filter back off — the reopened project stays because it is active.
    await page.click('#show-completed-toggle');
    await expect(page.locator('.left-cell.proj')).toHaveCount(3);
    await expect(page.locator('.left-cell.proj.completed')).toHaveCount(0);
  });
});
