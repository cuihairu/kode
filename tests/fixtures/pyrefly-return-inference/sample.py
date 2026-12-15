from entity_types import Avatar


def explicit_control(a: Avatar) -> list[int]:
    return a.get_ids()


def direct_list():
    return [1, 2]


def same_file_call():
    return direct_list()


def entity_method(a: Avatar):
    return a.get_ids()


def string_comprehension(a: Avatar):
    return [str(i) for i in a.get_ids()]


def empty_list_append():
    items = []
    items.append(1)
    return items
