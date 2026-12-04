"""Opt-in native runtime integration probe. Run only through run-thread-native-handoff.sh."""
import http.cookiejar
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import threading
import time
import urllib.error
import urllib.request
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

ROOT = Path('/work')
REPO = Path('/repo')
if not os.environ.get('PROBE_HOST_NET_INODE') or str(os.stat('/proc/self/ns/net').st_ino) == os.environ['PROBE_HOST_NET_INODE']:
    raise SystemExit('Refusing to run outside a private network namespace; use the shell launcher')
if not ROOT.is_dir() or not REPO.is_dir():
    raise SystemExit('Expected isolated /work and /repo mounts')
interfaces = [line.split(':', 1)[0].strip() for line in Path('/proc/net/dev').read_text().splitlines()[2:]]
if interfaces != ['lo']:
    raise SystemExit(f'Refusing network namespace with unexpected interfaces: {interfaces!r}')
for name in ('home', 'config', 'data', 'cache', 'state', 'tmp', 'project', 'codex-home'):
    (ROOT / name).mkdir()

A = '[thread-native-handoff:unique-A-8c1b]'
B = '[thread-native-handoff:unique-B-4e2f]'
S = '[thread-native-handoff:unique-steer-91fa]'
steer_enabled = os.environ.get('PROBE_STEER') == '1'
entered = threading.Event()
release = threading.Event()
codex_listening = threading.Event()
codex_release = threading.Event()
calls = []
calls_lock = threading.Lock()
source_completed = None


def last_user_messages(body, field):
    return [item for item in body.get(field, []) if isinstance(item, dict) and item.get('role') == 'user']


class LocalProvider(BaseHTTPRequestHandler):
    def log_message(self, *_args):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        path = self.path.split('?', 1)[0]
        if path == '/chat/v1/chat/completions':
            provider, user_items = 'opencode-chat', last_user_messages(body, 'messages')
        elif path == '/responses/v1/responses':
            provider, user_items = 'codex-responses', last_user_messages(body, 'input')
        else:
            self.send_error(404)
            return
        user_text = json.dumps(user_items, ensure_ascii=False)
        marked = [mark for mark in (A, B, S) if mark in user_text]
        # OpenCode also asks for titles; record all calls but hold only an actual A prompt.
        title = any(str(x.get('content', '')).startswith('You name conversations') for x in body.get('messages', []) if isinstance(x, dict) and x.get('role') == 'system')
        completion_at_arrival = None
        if provider == 'codex-responses' and B in marked:
            try:
                completion_at_arrival = bool(source_completed and source_completed())
            except Exception as error:
                completion_at_arrival = repr(error)
        call = {'provider': provider, 'model': body.get('model'), 'user_items': user_items, 'input': body.get('input'), 'markers': marked, 'title': title, 'source_completed_at_arrival': completion_at_arrival}
        with calls_lock:
            calls.append(call)
            number = len(calls)
            (ROOT / 'provider-calls.json').write_text(json.dumps(calls, indent=2))
        if provider == 'opencode-chat' and A in marked and not title:
            entered.set()
            if not release.wait(90):
                self.send_error(504, 'held A not released')
                return
        reply = 'native fixture reply: ' + provider
        if provider == 'opencode-chat':
            def chunk(choice):
                return {'id': 'chatcmpl-probe', 'object': 'chat.completion.chunk', 'created': 0, 'model': body.get('model'), 'choices': [choice]}
            parts = [chunk({'index': 0, 'delta': {'role': 'assistant', 'content': reply}, 'finish_reason': None}), chunk({'index': 0, 'delta': {}, 'finish_reason': 'stop'})]
            payload = ''.join('data: ' + json.dumps(p) + '\n\n' for p in parts) + 'data: [DONE]\n\n'
        else:
            item_id, response_id = f'msg_fixture_{number}', f'resp_fixture_{number}'
            item = {'id': item_id, 'type': 'message', 'role': 'assistant', 'status': 'completed', 'content': [{'type': 'output_text', 'text': reply, 'annotations': []}]}
            response = {'id': response_id, 'object': 'response', 'status': 'completed', 'model': body.get('model'), 'output': [item], 'usage': {'input_tokens': 1, 'output_tokens': 1, 'total_tokens': 2}}
            events = [
                {'type': 'response.created', 'response': {'id': response_id, 'object': 'response', 'status': 'in_progress', 'output': []}},
                {'type': 'response.output_item.added', 'output_index': 0, 'item': {'id': item_id, 'type': 'message', 'role': 'assistant', 'status': 'in_progress', 'content': []}},
                {'type': 'response.output_text.delta', 'item_id': item_id, 'output_index': 0, 'content_index': 0, 'delta': reply},
                {'type': 'response.output_item.done', 'output_index': 0, 'item': item},
                {'type': 'response.completed', 'response': response},
            ]
            if steer_enabled and B in marked and S not in marked and not codex_listening.is_set():
                self.send_response(200)
                self.send_header('Content-Type', 'text/event-stream')
                self.end_headers()
                self.wfile.write(('event: response.created\ndata: ' + json.dumps(events[0]) + '\n\n').encode())
                self.wfile.flush()
                codex_listening.set()
                if not codex_release.wait(120):
                    return
                self.wfile.write(''.join('event: ' + e['type'] + '\ndata: ' + json.dumps(e) + '\n\n' for e in events[1:]).encode())
                self.wfile.flush()
                return
            payload = ''.join('event: ' + e['type'] + '\ndata: ' + json.dumps(e) + '\n\n' for e in events)
        encoded = payload.encode()
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.send_header('Content-Length', str(len(encoded)))
        self.end_headers()
        self.wfile.write(encoded)


mock = ThreadingHTTPServer(('127.0.0.1', 0), LocalProvider)
threading.Thread(target=mock.serve_forever, daemon=True).start()
sock = socket.socket()
sock.bind(('127.0.0.1', 0))
port = sock.getsockname()[1]
sock.close()
origin = f'http://127.0.0.1:{port}'
env = {'PATH': '/opt/probe:/usr/bin:/bin', 'HOME': str(ROOT / 'home'), 'CODEX_HOME': str(ROOT / 'codex-home'),
       'XDG_CONFIG_HOME': str(ROOT / 'config'), 'XDG_DATA_HOME': str(ROOT / 'data'),
       'XDG_CACHE_HOME': str(ROOT / 'cache'), 'XDG_STATE_HOME': str(ROOT / 'state'), 'TMPDIR': str(ROOT / 'tmp'),
       'OPENCODE_DISABLE_MODELS_FETCH': 'true', 'OPENCODE_DISABLE_AUTOUPDATE': 'true', 'OPENAI_API_KEY': 'fixture-only'}
(ROOT / 'codex-home/config.toml').write_text(f'''model_provider = "local_probe"
[model_providers.local_probe]
name = "local probe"
base_url = "http://127.0.0.1:{mock.server_port}/responses/v1"
wire_api = "responses"
env_key = "OPENAI_API_KEY"
''')
children = []


def spawn(name, args, extra):
    log = (ROOT / (name + '.log')).open('ab', buffering=0)
    child = subprocess.Popen(args, cwd=REPO, env=env | extra, stdin=subprocess.DEVNULL, stdout=log, stderr=log, start_new_session=True)
    children.append((child, log))
    return child


jar = http.cookiejar.CookieJar()
opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
csrf = ''


def request(path, data=None, method=None):
    headers = {'Origin': origin}
    if csrf:
        headers['x-hub-csrf'] = csrf
    if data is not None:
        headers['Content-Type'] = 'application/json'
    req = urllib.request.Request(origin + path, data=None if data is None else json.dumps(data).encode(), headers=headers, method=method)
    try:
        with opener.open(req, timeout=15) as response:
            return json.loads(response.read())
    except urllib.error.HTTPError as error:
        raise RuntimeError(f'{path}: HTTP {error.code}: {error.read().decode()}') from None


def wait(label, fn, timeout=90):
    end = time.monotonic() + timeout
    last = None
    while time.monotonic() < end:
        try:
            last = fn()
            if last:
                return last
        except Exception as error:
            last = repr(error)
        time.sleep(.3)
    raise RuntimeError(f'{label}: timeout; last={last}')


def marked_calls():
    with calls_lock:
        return [dict(c) for c in calls if c['markers'] and not c['title']]


try:
    for binary in ('opencode', 'codex'):
        version = subprocess.check_output(['/opt/probe/' + binary, '--version'], env=env, text=True).strip()
        print(binary, version, flush=True)
        if binary == 'codex' and steer_enabled and version != 'codex-cli 0.168.0':
            raise RuntimeError(f'PROBE_STEER requires exactly codex-cli 0.168.0, got {version!r}')
    spawn('hub', ['/opt/probe/node', 'apps/server/src/main.ts'], {'HUB_HOST': '127.0.0.1', 'HUB_PORT': str(port), 'HUB_DATA_DIR': str(ROOT / 'hub-data'), 'HUB_SPAWN_WORKER': '0', 'HUB_TEST_ACCOUNT_FILE': str(ROOT / 'test-account'), 'HUB_MAIL_PROVIDER': 'log', 'HUB_MAIL_OUTBOX': str(ROOT / 'outbox.jsonl'), 'HUB_PUBLIC_URL': origin, 'HUB_THREAD_MULTI_BINDING': '1'})
    wait('hub health', lambda: request('/api/health'))
    request('/api/auth/login', {'email': 'test@agent-hub.local', 'password': (ROOT / 'test-account').read_text().strip()})
    csrf = next(c.value for c in jar if c.name == 'hub_csrf')
    pair = request('/api/workers/pairing', {})['code']
    enrolled = subprocess.run(['/opt/probe/node', 'apps/worker/src/enroll.ts'], cwd=REPO, env=env | {'HUB_URL': f'ws://127.0.0.1:{port}/worker', 'HUB_PAIR': pair, 'WORKER_LABEL': 'isolated-native'}, capture_output=True, text=True, timeout=30, check=True)
    worker_id, credential = enrolled.stdout.strip().splitlines()
    native = {'providers': {'local-probe': {'name': 'local-probe', 'env': ['LOCAL_PROBE_KEY'], 'package': '@opencode/ai/providers/openai-compatible', 'settings': {'baseURL': f'http://127.0.0.1:{mock.server_port}/chat/v1'}, 'models': {'local-probe-model': {'name': 'local-probe-model'}}}}}
    spawn('worker', ['/opt/probe/node', 'apps/worker/src/main.ts'], {'HUB_URL': f'ws://127.0.0.1:{port}/worker', 'HUB_WORKER_CREDENTIAL': credential, 'WORKER_ID': worker_id, 'WORKER_ORIGIN': 'remote', 'WORKER_LABEL': 'isolated-native', 'WORKER_ROOTS': str(ROOT), 'WORKER_STATE_DIR': str(ROOT / 'worker'), 'WORKER_RUNTIMES_DIR': str(ROOT / 'runtimes'), 'WORKER_MODEL_CHECK': '0', 'WORKER_CODEX_STEER': '1' if steer_enabled else '0', 'LOCAL_PROBE_KEY': 'fixture-only', 'CODEX_COMMAND': '/opt/probe/codex', 'OPENCODE_CONFIG_CONTENT': json.dumps(native), 'ACP_AGENTS': json.dumps([{'id': 'opencode', 'label': 'OpenCode', 'command': '/opt/probe/opencode', 'args': ['acp'], 'listModelsArgs': ['models']}])})
    def native_worker():
        workers = request('/api/workers')
        (ROOT / 'workers.json').write_text(json.dumps(workers, indent=2))
        def ready(w, agent):
            return any(m.get('agentId') == agent and m.get('models') and m.get('readiness', {}).get('state') == 'ready' for m in w.get('agentModels', []))
        return next((w for w in workers if w.get('workerId') == worker_id and w.get('state') == 'online' and ready(w, 'codex') and ready(w, 'opencode')), None)
    worker = wait('online native worker with both runtimes ready', native_worker, 120)
    codex_model = next(m['models'][0] for m in worker['agentModels'] if m.get('agentId') == 'codex' and m.get('models'))
    project = request('/api/projects', {'name': 'isolated native handoff', 'rootPath': str(ROOT / 'project'), 'workerId': worker_id})
    workspace = request(f"/api/projects/{project['id']}/workspaces", {'kind': 'long_lived', 'mode': 'link', 'path': str(ROOT / 'project'), 'workerId': worker_id})
    canvas = f"/api/projects/{project['id']}/canvas"
    assert len(request(canvas)['tasks']) == 0
    draft_id = 'native-handoff-draft'
    draft = {'projectId': project['id'], 'workspaceId': workspace['id'], 'workerId': worker_id, 'agentId': 'opencode', 'model': 'local-probe/local-probe-model', 'options': {}, 'text': A, 'attachmentIds': []}
    draft_path = '/api/me/thread-drafts/' + draft_id
    request(draft_path, {'baseRevision': 0, 'body': draft}, 'PUT')
    revision = request(draft_path)['draft']['revision']
    launch_body = dict(draft, draftId=draft_id, revision=revision, commandId='native-first')
    first = request('/api/threads/launch', launch_body)['receipt']
    assert request('/api/threads/launch', launch_body)['receipt'] == first
    def ended(session_id, delivery_id):
        return any(e['event'].get('kind') == 'ended' and e['event'].get('deliveryId') == delivery_id and e['event'].get('outcome') == 'done' for e in request('/api/sessions/' + session_id + '/events'))
    source_completed = lambda: ended(first['sessionId'], first['deliveryId'])
    def source_reached():
        if entered.is_set():
            return True
        deliveries = request('/api/sessions/' + first['sessionId'] + '/deliveries')
        if any(d.get('state') == 'undelivered' for d in deliveries):
            raise SystemExit(f'A undelivered before provider: {deliveries!r}')
        return False
    wait('A reaching real OpenCode provider', source_reached)
    first_session = request('/api/sessions/' + first['sessionId'])
    assert first_session['agentSessionRef'] and first_session['agentId'] == 'opencode'
    thread = first['threadId']
    turn_path = f'/api/threads/{thread}/turns'
    second_body = {'messageId': 'native-second', 'text': B, 'selection': {'agentId': 'codex', 'model': codex_model}, 'disclosure': 'only-this'}
    second = request(turn_path, second_body)['receipt']
    assert second['state'] == 'queued' and 'sessionId' not in second, second
    assert request(turn_path, second_body)['receipt'] == second
    assert [(c['provider'], c['markers']) for c in marked_calls()] == [('opencode-chat', [A])], marked_calls()
    assert request(f'{turn_path}/receipts/native-second')['receipt'] == second
    release.set()
    granted = wait('managed B grant', lambda: (lambda r: r if r and r.get('state') == 'granted' else None)(request(f'{turn_path}/receipts/native-second')['receipt']), 120)
    assert granted['turnId'] == second['turnId'] and granted['threadId'] == thread
    assert granted['sessionId'] != first['sessionId'] and granted['deliveryId'] != first['deliveryId']
    dest = request('/api/sessions/' + granted['sessionId'])
    assert dest['agentId'] == 'codex' and dest['model'] == codex_model
    assert dest['workspaceId'] == first_session['workspaceId'] == workspace['id'] and dest['workerId'] == worker_id
    assert dest['taskId'] is None and first_session['taskId'] is None
    wait('A ended', lambda: ended(first['sessionId'], first['deliveryId']))
    if steer_enabled:
        assert codex_listening.wait(90), 'Codex never entered held Responses stream for B'
        steer_path = f'/api/threads/{thread}/steer'
        def available_steer():
            status = request(steer_path)
            (ROOT / 'steer-status.json').write_text(json.dumps(status, indent=2))
            if status.get('available'):
                return status
            return None
        status = wait('B native steer availability', available_steer, 90)
        assert status == {'available': True, 'turnId': granted['turnId'], 'agentId': 'codex', 'model': codex_model}, status
        dest = request('/api/sessions/' + granted['sessionId'])
        native_ref = dest['agentSessionRef']
        assert native_ref, dest
        steer_body = {'messageId': 'native-steer', 'text': S, 'selection': {'agentId': 'codex', 'model': codex_model}, 'expectedTurnId': granted['turnId']}
        steer_reply = request(steer_path, steer_body)
        (ROOT / 'steer-receipt.json').write_text(json.dumps(steer_reply, indent=2))
        receipt = steer_reply['receipt']
        assert receipt == {'threadId': thread, 'messageId': 'native-steer', 'turnId': granted['turnId'], 'state': receipt.get('state')} and receipt['state'] in ('accepted', 'not_sent', 'unknown'), receipt
        assert request(steer_path, steer_body) == steer_reply
        assert request(steer_path + '/receipts/native-steer') == steer_reply
        # A rejection or ambiguous transport is evidence, not a successful steer.
        assert receipt['state'] == 'accepted', f'native steer not confirmed: {receipt!r}'
        assert request('/api/sessions/' + granted['sessionId'])['agentSessionRef'] == native_ref
        assert len(request('/api/sessions/' + granted['sessionId'] + '/deliveries')) == 1
        codex_release.set()
        wait('supplement in Codex Responses input', lambda: any(S in c['markers'] for c in marked_calls()), 120)
    wait('B ended', lambda: ended(granted['sessionId'], granted['deliveryId']), 120)
    dest = request('/api/sessions/' + granted['sessionId'])
    assert dest['agentSessionRef'] and dest['agentSessionRef'] != first_session['agentSessionRef']
    if steer_enabled:
        assert dest['agentSessionRef'] == native_ref
    actual = marked_calls()
    assert [(c['provider'], c['markers']) for c in actual[:2]] == [('opencode-chat', [A]), ('codex-responses', [B])], actual
    if steer_enabled:
        supplements = [c for c in actual if S in c['markers']]
        assert len(actual) == 3 and len(supplements) == 1 and supplements[0]['provider'] == 'codex-responses' and supplements[0]['model'] == codex_model and A not in json.dumps(supplements[0]['input']), actual
        items = [item for item in supplements[0]['user_items'] if S in json.dumps(item)]
        assert len(items) == 1 and [part.get('text') for part in items[0]['content'] if isinstance(part, dict) and part.get('type') == 'input_text'] == [S], items
        assert all(c['provider'] == 'codex-responses' for c in actual[2:]), actual
    else:
        assert len(actual) == 2, actual
    assert actual[0]['model'] == 'local-probe-model' and actual[1]['source_completed_at_arrival'] is True, actual
    assert actual[1]['model'] == codex_model
    assert A not in json.dumps(actual[1]['input'])
    b_items = [item for item in actual[1]['user_items'] if B in json.dumps(item)]
    assert len(b_items) == 1 and [part.get('text') for part in b_items[0]['content'] if isinstance(part, dict) and part.get('type') == 'input_text'] == [B], b_items
    assert request(turn_path, second_body)['receipt'] == granted
    assert request(f'{turn_path}/receipts/native-second')['receipt'] == granted
    for receipt, text in ((first, A), (granted, B)):
        events = [row['event'] for row in request('/api/sessions/' + receipt['sessionId'] + '/events')]
        assert sum(event.get('kind') == 'prompt' and event.get('text') == text for event in events) == 1
        assert sum(event.get('kind') == 'ended' and event.get('deliveryId') == receipt['deliveryId'] for event in events) == 1
        reply = 'native fixture reply: ' + ('opencode-chat' if text == A else 'codex-responses')
        text_output = ''.join(event.get('delta', '') for event in events if event.get('kind') == 'text')
        assert (text_output == reply if not steer_enabled or text == A else reply in text_output), events
        deliveries = request('/api/sessions/' + receipt['sessionId'] + '/deliveries')
        assert len(deliveries) == 1 and deliveries[0]['id'] == receipt['deliveryId'], deliveries
    assert len(request(canvas)['tasks']) == 0
    assert request('/api/threads/' + thread)['thread']['sessionId'] == granted['sessionId']
    print('PASS: authenticated draft launch; real OpenCode ACP held A; queued only-this native Codex B; distinct sessions/references, same thread/workspace, no task, no replay duplicate' + ('; native steer accepted and supplement observed in Codex Responses' if steer_enabled else ''), flush=True)
except Exception as error:
    print('FAIL:', repr(error), flush=True)
    raise
finally:
    release.set()
    codex_release.set()
    for child, log in reversed(children):
        if child.poll() is None:
            try:
                os.killpg(child.pid, signal.SIGTERM)
                child.wait(timeout=8)
            except subprocess.TimeoutExpired:
                os.killpg(child.pid, signal.SIGKILL)
                child.wait()
            except ProcessLookupError:
                pass
        log.close()
    mock.shutdown()
    mock.server_close()
