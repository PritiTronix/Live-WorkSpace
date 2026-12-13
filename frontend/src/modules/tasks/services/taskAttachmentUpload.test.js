import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

const root = path.resolve(import.meta.dirname, '..');

test('taskService exposes multipart uploadAttachment calling /tasks/:id/attachments/upload', async () => {
  const serviceSrc = fs.readFileSync(path.join(root, 'services', 'taskService.js'), 'utf8');
  assert.match(serviceSrc, /uploadAttachment:\s*async\s*\(taskId,\s*file\)/);
  assert.match(serviceSrc, /formData\.append\('file',\s*file\)/);
  assert.match(serviceSrc, /\$\{BASE\}\/\$\{taskId\}\/attachments\/upload/);
});

test('CommentComposerAndAttachmentPicker uploads binary via uploadAttachment and uses task download URL fallback', () => {
  const pickerSrc = fs.readFileSync(
    path.join(root, 'components', 'CommentComposerAndAttachmentPicker.jsx'),
    'utf8',
  );
  assert.match(pickerSrc, /taskService\.uploadAttachment\(taskId,\s*file\)/);
  assert.doesNotMatch(pickerSrc, /taskService\.registerAttachment\(/);
  assert.match(pickerSrc, /\/api\/v1\/tasks\/\$\{taskId\}\/attachments\/\$\{att\.id\}\/download/);
});
