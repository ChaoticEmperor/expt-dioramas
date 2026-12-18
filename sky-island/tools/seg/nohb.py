# hide the homebrew torchaudio (built for another torch, fails to load) from transformers
import sys, importlib.abc
class _Block(importlib.abc.MetaPathFinder):
    def find_spec(self, name, path=None, target=None):
        if name == 'torchaudio' or name.startswith('torchaudio.'): raise ModuleNotFoundError(name)
        return None
sys.meta_path.insert(0, _Block())
import importlib.util as _u
_orig = _u.find_spec
_u.find_spec = lambda n, *a, **k: None if n == 'torchaudio' or n.startswith('torchaudio.') else _orig(n, *a, **k)
