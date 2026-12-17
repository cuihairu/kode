from pathlib import Path


def test_avatar_has_one_real_mercenary_summon_implementation():
    source = (Path(__file__).parents[2] / 'templates' / 'assets' / 'scripts' / 'base' / 'Avatar.py').read_text(encoding='utf-8')
    assert source.count('def reqSummonMerc(') == 1
    implementation = source.split('def reqSummonMerc(self):', 1)[1].split('\n\tdef ', 1)[0]
    assert 'self.cell.summonMerc' in implementation
    assert '\n\t\tpass' not in implementation
