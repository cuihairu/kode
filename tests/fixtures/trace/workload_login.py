# -*- coding: utf-8 -*-
"""FLOW-024 profiling workload: login sequence shape.

Normal chain: onClientEnabled (method) → buildLoginMsg (method) → sanitizeName (module function);
exception chain: loadAccount (method) raises KeyError on its local line, caught by onClientEnabled — the
exception location and propagation shape both land on real file lines (the profiler records the def declaration line via co_firstlineno).
"""


class Account:
    def onClientEnabled(self):
        self.lastError = None
        self.buildLoginMsg("hero")
        try:
            self.loadAccount("hero")
        except KeyError as ex:
            self.lastError = "missing:%s" % ex.args[0]

    def buildLoginMsg(self, name):
        return {"name": sanitizeName(name)}

    def loadAccount(self, name):
        accounts = {}
        return accounts[name]


def sanitizeName(name):
    return name.strip()


def main():
    account = Account()
    account.onClientEnabled()
    assert account.lastError == "missing:hero", account.lastError
