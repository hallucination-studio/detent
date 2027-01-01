import hashlib
import unittest

from src.app import export


def check_export(case, size):
    expected = b"".join(b"item-%d\n" % i for i in range(size))
    data = export(size)
    case.assertEqual(data.count(b"\n"), size)
    case.assertEqual(data, expected)
    case.assertEqual(hashlib.sha256(data).digest(), hashlib.sha256(expected).digest())


class Orders(unittest.TestCase):
    def test_small(self):
        check_export(self, 3)
