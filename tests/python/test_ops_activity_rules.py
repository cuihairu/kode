from pathlib import Path
import sys
sys.path.insert(0, str(Path(__file__).parents[2] / "templates" / "assets" / "scripts" / "common"))
import activities
import pytest

def test_monthly_card_extends_live_expiry_or_starts_today():
    assert activities.extend_expiry(120, 100, 30) == 150
    assert activities.extend_expiry(80, 100, 30) == 130
    with pytest.raises(ValueError):
        activities.extend_expiry(0, 1, 0)

def test_double_exp_multiplier_is_only_active_inside_window():
    assert activities.multiplier(activities.ACT_DOUBLE_EXP, activities.ACT_STATE_ON, 10, 20, 15) == 2
    assert activities.multiplier(activities.ACT_DOUBLE_EXP, activities.ACT_STATE_ON, 10, 20, 21) == 1
