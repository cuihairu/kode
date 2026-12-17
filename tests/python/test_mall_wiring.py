from pathlib import Path


def test_avatar_has_one_real_mall_purchase_entrypoint():
    source = (Path(__file__).parents[2] / 'templates' / 'assets' / 'scripts' / 'base' / 'Avatar.py').read_text(encoding='utf-8')
    assert source.count('def reqBuyGoods(') == 1
    implementation = source.split('def reqBuyGoods(self, goodsId):', 1)[1].split('\n\tdef ', 1)[0]
    assert 'Mall' in implementation
    assert 'self.cell.mallBuy' in implementation
    assert '\n\t\tpass' not in implementation
