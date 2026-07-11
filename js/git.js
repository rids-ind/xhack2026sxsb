async function fetchGraph() {
  try {
    const res = await fetch('/api/git/graph');
    if (!res.ok) throw new Error('Graph endpoint error');
    const data = await res.json();
    renderGraph(data);
  } catch (err) {
    document.getElementById('graph').innerText = 'Failed to load graph: ' + err.message;
  }
}

function renderGraph(data) {
  const container = document.getElementById('graph');
  container.innerHTML = '';
  if (!data || !Array.isArray(data.branches) || data.branches.length === 0) {
    container.innerHTML = '<div style="color:#98b1c6">No branches found in repository.</div>';
    return;
  }

  data.branches.forEach(branch => {
    const col = document.createElement('div');
    col.className = 'branch-col';
    const name = document.createElement('div');
    name.className = 'branch-name';
    name.textContent = branch.name + (branch.remote ? ' (remote)' : '');
    col.appendChild(name);

    if (!branch.commits || branch.commits.length === 0) {
      const empty = document.createElement('div'); empty.textContent = 'No commits'; empty.style.color = '#98b1c6'; col.appendChild(empty);
    } else {
      branch.commits.forEach(c => {
        const cm = document.createElement('div'); cm.className = 'commit';
        const dot = document.createElement('div'); dot.className = 'dot';
        const body = document.createElement('div');
        const msg = document.createElement('div'); msg.className = 'commit-msg'; msg.textContent = c.hash + ' — ' + c.message;
        const meta = document.createElement('span'); meta.className = 'commit-meta'; meta.textContent = c.author + ' • ' + c.date;
        body.appendChild(msg); body.appendChild(meta);
        cm.appendChild(dot); cm.appendChild(body);
        col.appendChild(cm);
      });
    }
    container.appendChild(col);
  });
}

fetchGraph();
