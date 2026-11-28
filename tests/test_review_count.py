from tests.fixtures.review_count import seed_records
from tests.test_task_runner import Base, ONE, spec


class ReviewCountTests(Base):
    def test_total_includes_records_beyond_the_page_walk(self):
        task = self.verb('create', spec=spec(output={'kind': 'read_text'}))
        seed_records(self.record, self.one, ONE, records=260, pending=22, task=task['id'])

        page = self.verb('reviewItems', taskId=task['id'])
        self.assertEqual(len(page['items']), 20)
        self.assertIsNotNone(page['nextOffset'])
        self.assertEqual(self.verb('reviewCount', taskId=task['id']), {'waitingTotal': 22})
