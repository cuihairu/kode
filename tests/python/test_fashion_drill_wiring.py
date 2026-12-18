from pathlib import Path


ROOT = Path(__file__).parents[2] / 'templates' / 'assets' / 'scripts'


def test_fashion_drill_is_armed_once_per_bot_entity():
    bots = (ROOT / 'bots' / 'Avatar.py').read_text(encoding='utf-8')
    on_enter_world = bots.split('def onEnterWorld(self):', 1)[1].split('\n\tdef ', 1)[0]
    assert 'if not getattr(self, "_fashionDrillFired", False):' in on_enter_world
    assert 'self._fashionDrillFired = True' in on_enter_world
    assert 'self.base.reqFashionDrill()' in on_enter_world


def test_base_fashion_drill_does_not_replace_an_active_timer():
    base = (ROOT / 'base' / 'Avatar.py').read_text(encoding='utf-8')
    start = base.split('def reqFashionDrill(self):', 1)[1].split('\n\tdef ', 1)[0]
    assert 'if getattr(self, "_fashionDrillStarted", False):' in start
    assert start.index('self._fashionDrillStarted = True') < start.index('self.addTimer(')
