const express = require('express');
const { authenticate } = require('../middleware/auth');
const { Notification, serialize } = require('../model');

const router = express.Router();
router.use(authenticate);

router.get('/', async (req, res) => {
  const rows = await Notification.find({ user_id: req.user._id }).sort({ _id: -1 }).limit(50).lean();
  const notifications = rows.map(serialize);
  const unread = notifications.filter((r) => !r.is_read).length;
  res.json({ notifications, unread_count: unread });
});

router.post('/:id/read', async (req, res) => {
  await Notification.updateOne({ _id: req.params.id, user_id: req.user._id }, { $set: { is_read: true } });
  res.json({ success: true });
});

router.post('/read-all', async (req, res) => {
  await Notification.updateMany({ user_id: req.user._id }, { $set: { is_read: true } });
  res.json({ success: true });
});

router.delete('/:id', async (req, res) => {
  await Notification.deleteOne({ _id: req.params.id, user_id: req.user._id });
  res.json({ success: true });
});

module.exports = router;
