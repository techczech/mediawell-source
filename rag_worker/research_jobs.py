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

    def recover(self):
        with self.lock:
            self.closed = False
            recover_results()

    def submit(self, request=None, result_id=None, agent='human'):
        with self.lock:
            if self.closed or self.thread and self.thread.is_alive():
                raise DesktopError('Research is busy. Cancel it or wait before starting another operation.')
            if result_id:
                result, snapshot = load_result(result_id)
                if result['state'] not in {'interrupted', 'cancelled', 'partial'}:
                    raise DesktopError('This result cannot resume. Start a new research operation.')
                result.setdefault('events', []).append(dict(action='resume', agent=agent))
                result['state'] = 'queued'
                save_result(result, snapshot)
            else:
                result = self.service.create(request)
            self.result_id = result['id']
            self.cancelled = threading.Event()
            self.cancel_agent = None
            def work():
                value = self.service.execute(result['id'], self.cancelled.is_set, resume=bool(result_id))
                with self.lock:
                    if self.cancelled.is_set() and getattr(self, 'cancel_agent', None):
                        _, snapshot = load_result(result['id'])
                        value.setdefault('events', []).append(dict(action='cancel-requested', agent=self.cancel_agent))
                        save_result(value, snapshot)
            # The app already owns this engine process and its shutdown group. No
            # independent worker/service or persistent access credential is created.
            self.thread = threading.Thread(target=work, name='mediawell-research')
            self.thread.start()
            return result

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
