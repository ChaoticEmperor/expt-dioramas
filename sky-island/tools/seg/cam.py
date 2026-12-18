"""The reference camera (same as tools/trace.py and js camera): pixel <-> world for the 2626x1472 reference."""
import numpy as np

W, H = 2626, 1472
CAM = {'fov': 22.0, 'az': -36.0, 'el': 28.0, 'dist': 69.0, 'target': [0.0, 0.0, 0.0]}

a, e = np.radians(CAM['az']), np.radians(CAM['el'])
_d = np.array([np.sin(a) * np.cos(e), np.sin(e), np.cos(a) * np.cos(e)])
T = np.array(CAM['target'], float)
C = T + _d * CAM['dist']
F = -_d
R = np.cross(F, [0, 1, 0]); R /= np.linalg.norm(R)
U = np.cross(R, F)
FY = (H / 2) / np.tan(np.radians(CAM['fov']) / 2)


def w2p(X):
    X = np.atleast_2d(np.asarray(X, float))
    Y = X - C
    z = Y @ F
    return np.stack([W / 2 + FY * (Y @ R) / z, H / 2 - FY * (Y @ U) / z], 1)


def depth(X):
    return (np.atleast_2d(np.asarray(X, float)) - C) @ F


def rays(px, py):
    """unnormalised rays with unit forward component: C + d * z is the point at view depth z"""
    px = np.asarray(px, float); py = np.asarray(py, float)
    return F[None] + R[None] * ((px - W / 2) / FY)[:, None] - U[None] * ((py - H / 2) / FY)[:, None]


def p2plane(px, py, y=0.0):
    d = rays(np.atleast_1d(px), np.atleast_1d(py))
    t = (y - C[1]) / d[:, 1]
    return C[None] + d * t[:, None]
