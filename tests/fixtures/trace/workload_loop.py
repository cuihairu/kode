"""FLOW-029 overhead measurement workload: a fixed number of function calls (2000 by default) for
measuring profiler overhead against budget (N is tunable via environment variable; main asserts all calls ran and exits non-zero on failure)."""


def leaf(value):
    return value + 1


def ring(count):
    total = 0
    for i in range(count):
        total += leaf(i)
    return total


def main():
    import os

    count = int(os.environ.get('TRACE_LOOP_N', '2000'))
    total = ring(count)
    assert total == sum(range(count)) + count, 'loop result mismatch'
    print(f'loop-ok count={count} total={total}')


if __name__ == '__main__':
    main()
