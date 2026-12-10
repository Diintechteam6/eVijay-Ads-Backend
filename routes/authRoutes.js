const express = require('express');
const authController = require('../controllers/authController');
const { authenticate } = require('../middleware/auth');

const router = express.Router();

router.post('/admin/login', authController.adminLogin);
router.post('/admin/verify-2fa', authController.verifyAdmin2FA);
router.post('/client/login', authController.clientLogin);
router.post('/partner/login', authController.partnerLogin);
router.post('/google', authController.googleLogin);
router.post('/otp/request', authController.requestOtp);
router.post('/otp/verify', authController.verifyOtpLogin);
router.post('/partner/register', authController.partnerRegister);
router.post('/invite/accept', authController.acceptInvite);
router.post('/password-reset/confirm', authController.resetPasswordConfirm);
router.post('/refresh', authController.refreshToken);
router.post('/logout', authenticate, authController.logout);
router.post('/revoke-all', authenticate, authController.revokeAllSessions);
router.get('/me', authenticate, authController.getMe);

module.exports = router;
