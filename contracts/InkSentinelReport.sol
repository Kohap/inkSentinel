// SPDX-License-Identifier: MIT
// STAGING REFERENCE ONLY (token kit V3): not deployed, not compiled by the
// app build, no OpenZeppelin dependency added. Starts paused. Production
// use requires independent security review of the exact deployed token +
// this contract, finality/recovery testing and explicit owner approval.
pragma solidity 0.8.36;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {ReentrancyGuard} from "@openzeppelin/contracts/utils/ReentrancyGuard.sol";
import {IERC20Metadata} from "@openzeppelin/contracts/token/ERC20/extensions/IERC20Metadata.sol";

interface IReportToken is IERC20Metadata {
    function burnFrom(address holder, uint256 amount) external;
}

/// @notice Staging reference only. The backend delivers credits after finality.
/// @dev No escrow, token withdrawal, arbitrary calls, or automatic redemption.
contract InkSentinelReport is EIP712, ReentrancyGuard {
    IReportToken public immutable token;
    address public immutable governor;
    address public issuer;
    bool public paused = true;
    uint256 public epoch = 1;
    uint256 public minimum = 25_000 ether;
    uint256 public price = 250 ether;
    uint256 public lastChange;
    mapping(bytes32 => bool) public used;

    struct Proposal { uint256 minimum; uint256 price; uint256 effective; }
    Proposal public proposal;
    bytes32 private constant TYPE_HASH = keccak256(
        "Report(bytes32 id,address holder,address token,uint256 minimum,uint256 price,uint256 epoch,uint256 expires)"
    );
    event ReportBurned(bytes32 indexed id, address indexed holder, uint256 amount, uint256 epoch);
    event TermsProposed(uint256 minimum, uint256 price, uint256 effective);
    event TermsCancelled();
    event TermsApplied(uint256 minimum, uint256 price, uint256 epoch);
    event Status(bool paused, address issuer, uint256 epoch);

    error Forbidden();
    error Invalid();
    error Inactive();
    error Balance();
    error Allowance();
    error BurnMismatch();

    modifier onlyGovernor() {
        if (msg.sender != governor) revert Forbidden();
        _;
    }
    constructor(IReportToken asset, address admin, address signer)
        EIP712("InkSentinel Report", "1") {
        if (block.chainid != 31337 && block.chainid != 57073) revert Invalid();
        if (address(asset).code.length == 0 || asset.decimals() != 18 ||
            admin == address(0) || signer == address(0) || signer == admin) revert Invalid();
        token = asset;
        governor = admin;
        issuer = signer;
    }

    // Governance should be an independently secured multisig. Every transition
    // invalidates outstanding signed orders, including those issued before a pause.
    function setPaused(bool stop) external onlyGovernor {
        if (stop == paused) revert Invalid();
        if (lastChange == 0 && !stop) lastChange = block.timestamp;
        paused = stop;
        ++epoch;
        emit Status(paused, issuer, epoch);
    }

    function rotateIssuer(address signer) external onlyGovernor {
        if (!paused || signer == address(0) || signer == governor || signer == issuer) revert Invalid();
        issuer = signer;
        ++epoch;
        emit Status(paused, issuer, epoch);
    }

    // Price data, public notice, and final approval are off-chain responsibilities.
    function propose(uint256 floor, uint256 cost) external onlyGovernor {
        if (lastChange == 0 || block.timestamp < lastChange + 30 days || proposal.effective != 0 ||
            floor == 0 || cost == 0 || floor > minimum || cost > price ||
            (floor == minimum && cost == price) || floor % 1 ether != 0 || cost % 1 ether != 0)
            revert Invalid();
        proposal = Proposal(floor, cost, block.timestamp + 7 days);
        emit TermsProposed(floor, cost, proposal.effective);
    }

    function cancel() external onlyGovernor {
        if (proposal.effective == 0) revert Invalid();
        delete proposal;
        emit TermsCancelled();
    }

    function applyTerms(uint256 expectedMinimum, uint256 expectedPrice, uint256 expectedTime)
        external onlyGovernor {
        Proposal memory p = proposal;
        if (!paused || p.effective == 0 || block.timestamp < p.effective ||
            expectedTime != p.effective || expectedPrice != p.price ||
            expectedMinimum != p.minimum) revert Invalid();
        minimum = p.minimum;
        price = p.price;
        lastChange = block.timestamp;
        delete proposal;
        ++epoch;
        emit TermsApplied(minimum, price, epoch);
    }

    /// @dev The holder personally calls redeem. The server signature binds a
    /// unique reserved order to the exact caller, asset, terms, chain and contract.
    function redeem(bytes32 id, uint256 expires, bytes calldata signature) external nonReentrant {
        if (paused) revert Inactive();
        if (id == bytes32(0) || used[id] || block.timestamp >= expires ||
            expires > block.timestamp + 10 minutes) revert Invalid();
        uint256 cost = price;
        uint256 floor = minimum;
        uint256 revision = epoch;
        bytes32 data = keccak256(abi.encode(TYPE_HASH, id, msg.sender, address(token),
            floor, cost, revision, expires));
        if (ECDSA.recover(_hashTypedDataV4(data), signature) != issuer) revert Forbidden();
        uint256 beforeBalance = token.balanceOf(msg.sender);
        if (beforeBalance < floor + cost) revert Balance();
        if (token.allowance(msg.sender, address(this)) != cost) revert Allowance();
        uint256 beforeSupply = token.totalSupply();
        used[id] = true;
        token.burnFrom(msg.sender, cost);
        uint256 afterBalance = token.balanceOf(msg.sender);
        if (afterBalance < floor || afterBalance != beforeBalance - cost ||
            token.totalSupply() != beforeSupply - cost ||
            token.allowance(msg.sender, address(this)) != 0 ||
            paused || revision != epoch) revert BurnMismatch();
        emit ReportBurned(id, msg.sender, cost, revision);
    }
}
