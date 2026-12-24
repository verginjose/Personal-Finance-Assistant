"""Build the public API inventory from the Rust routers and query dispatchers."""
from pathlib import Path
import re

ROOT = Path(__file__).resolve().parents[2]


def routes():
    result = set()
    for service in ('auth', 'command'):
        for file in (ROOT / (service + '-service') / 'rust').rglob('*.rs'):
            source = file.read_text()
            for match in re.finditer(r'\.route\(\s*"(/[^"]+)",(.*?)(?=\n\s*\.(?:route|layer|merge|with_state)\(|\n\})', source, re.S):
                path, handler = match.groups()
                if path.startswith('/notifications'):
                    path = '/command' + path
                if path.startswith('/command/'):
                    path = '/api' + path
                if not path.startswith('/api/'):
                    continue
                path = re.sub(r'\{[^}]+\}', ':id', path)
                if path.startswith('/api/storage/'):
                    path = '/api/storage/:object'
                for verb in re.findall(r'\b(get|put|post|delete|patch)\s*\(', handler):
                    result.add(verb.upper() + ' ' + path)
    query = ROOT / 'query-service/rust'
    for name in ('routes.rs', 'ledger/mod.rs', 'groups.rs', 'analytics.rs', 'planning/mod.rs'):
        source = (query / name).read_text().split('#[cfg(test)]')[0]
        for path in re.findall(r'"(/query/[a-z/-]*[a-z])"', source):
            result.add('GET /api' + path)
    # These dispatchers parse IDs and match the remaining suffix.
    for path in ('entries/:id', 'goals/:id/transactions', 'analytics/goals/:id/forecast',
                 'groups/:id', 'groups/:id/balances', 'groups/:id/expenses',
                 'groups/:id/expenses/:id', 'groups/:id/members', 'groups/:id/activity',
                 'groups/:id/spending'):
        result.add('GET /api/query/' + path)
    return sorted(result)


if __name__ == '__main__':
    print('\n'.join(routes()))
