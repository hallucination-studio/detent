from src.app import export


def test_small():
    assert export(3) == b"item-0\nitem-1\nitem-2\n"
