"""One cancellable research task in the owned engine; SQLite checkpoints survive exit."""
import threading
from .desktop_config import DesktopError
from .research_operations import ResearchService
from .research_storage import inspect_result, load_result, save_result, recover_results


class ResearchJobs:
    def __init__(self):
        self.lock = threading.RLock()
        self.service = ResearchService()
        self.thread = None
        self.result_id = None
        self.cancelled = threading.Event()
        self.closed = False
        self.failure = None

    def recover(self):
        with self.lock:
            self.closed = False
            recover_results()

    def submit(self, request=None, result_id=None, agent='human'):
        with self.lock:
            if self.closed or self.thread and self.thread.is_alive():
                raise DesktopError('Research is busy. Cancel it or wait before starting another operation.')
            if result_id:
                result, _ = load_result(result_id)
                # A record left queued/running by a failed worker in this session is resumable.
                if self.live(result)['state'] not in {'interrupted', 'cancelled', 'partial'}:
                    raise DesktopError('This result cannot resume. Start a new research operation.')
                result.setdefault('events', []).append(dict(action='resume', agent=agent))
                result['state'] = 'queued'
                save_result(result)
                self.failure = None
            else:
                result = self.service.create(request)
            self.result_id = result['id']
            self.cancelled = threading.Event()
            self.cancel_agent = None
            def work():
                try:
                    value = self.service.execute(result['id'], self.cancelled.is_set, resume=bool(result_id))
                    with self.lock:
                        if self.cancelled.is_set() and getattr(self, 'cancel_agent', None):
                            value.setdefault('events', []).append(dict(action='cancel-requested', agent=self.cancel_agent))
                            save_result(value)
                except Exception:
                    self._stopped(result['id'])
            # The app already owns this engine process and its shutdown group. No
            # independent worker/service or persistent access credential is created.
            self.thread = threading.Thread(target=work, name='mediawell-research')
            self.thread.start()
            return result

    def _stopped(self, result_id):
        # A read/write failure outside the operation's own handling (for example a
        # locked or full database) must not leave a silently "running" result.
        # Recording it is best effort: storage may be the thing that failed.
        message = ('Research stopped because MediaWell could not read or save its research records. '
                   'Completed readings are kept; resume when storage is available.')
        with self.lock:
            self.failure = dict(id=result_id, state='interrupted', message=message)
        try:
            value, _ = load_result(result_id)
            if value['state'] in {'queued', 'running'}:
                value.update(state='interrupted', claims=[], message=message)
                save_result(value)
            with self.lock:
                self.failure = None
        except Exception:
            pass

    def live(self, value):
        """Saved state as this session knows it: a queued/running record with no live
        worker is reported as interrupted (restart recovery persists the same)."""
        with self.lock:
            active = self.result_id == value.get('id') and self.thread is not None and self.thread.is_alive()
            failure = self.failure if self.failure and self.failure['id'] == value.get('id') else None
        if value.get('state') in {'queued', 'running'} and not active:
            # The caller may have loaded this projection just before the worker saved
            # its terminal state and exited. Prefer durable state when it is readable;
            # if storage is unavailable, retain the session's interruption projection.
            try:
                persisted, _ = load_result(value['id'])
                if persisted.get('state') not in {'queued', 'running'}:
                    # List and progress reads are deliberately compact storage
                    # projections; refresh their existing field set only. Full result
                    # reads receive all newly completed content as well.
                    if set(value) == {'id', 'state', 'request', 'created', 'updated', 'coverage'}:
                        keys = ('id', 'state', 'request', 'created', 'updated', 'coverage')
                        return {key: persisted[key] for key in keys if key in persisted}
                    if set(value) == {'id', 'state', 'coverage', 'message', 'updated'}:
                        keys = ('id', 'state', 'coverage', 'message', 'updated')
                        return {key: persisted[key] for key in keys if key in persisted}
                    return persisted
            except Exception:
                pass
            return value | dict(state='interrupted', message=(failure or {}).get('message',
                'Research is not running in this session. Resume to reuse completed readings.'))
        return value

    def cancel(self, result_id, agent):
        with self.lock:
            if result_id != self.result_id or not self.thread or not self.thread.is_alive():
                raise DesktopError('There is no running research operation to cancel.')
            self.cancel_agent = agent
            self.cancelled.set()
            return dict(id=result_id, cancellation_requested=True, agent=agent)

    def close(self):
        with self.lock:
            self.closed = True
            self.cancelled.set()
            thread = self.thread
        if thread:
            thread.join(timeout=5)
